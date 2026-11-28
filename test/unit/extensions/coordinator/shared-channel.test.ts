/**
 * @vitest-environment node
 *
 * shared-channel（fork runner 的 idempotent registerChannel 进程级等价物）。
 *
 * 生产拓扑是一根进程级桥（fd3 单例）：coordinator 扩展的 ServerChannel handler
 * 与 subagent-v2 的 ClientChannel 都落在这根桥的同一个 "coordinator" entry 上。
 * 测试注入内存端点的共享桥（setSharedBridgeForTests，绝不探测真实 fd 3），
 * 用一个假宿主扮演 app：把桥写出的 `__call` 帧回一个 reply 帧（client.invoke
 * 回包走 push，与 app 的 `channel.send({...result, invokeId})` 同帧型）。
 *
 * 钉住的语义：
 *  - attachChannel 复用已注册 handle，绝不清属主 ServerChannel 的处理器
 *    （host call 仍有 reply）——旧实现（直接 bridge.registerChannel 替换）会让
 *    此断言红：handler 被清空，reply 不再出现；
 *  - registerPrimaryChannel 每次替换处理器（reload 语义）：旧 handler 失效，
 *    新 handle + 新 handler 重新回答；
 *  - attach 先于 primary（扩展单独加载顺序）时自建，随后 primary 注册接管；
 *  - 属主替换后，attach 持有的旧 handle 的 client.call 仍工作（entry 不变）。
 */
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	ExtensionBridge,
	resetSharedBridgeForTests,
	setSharedBridgeForTests,
} from "../../../../extensions/_compat/bridge";
import { createTypedChannel } from "../../../../extensions/_compat/channel";
import {
	attachChannel,
	registerPrimaryChannel,
	resetSharedChannelsForTests,
} from "../../../../extensions/coordinator/shared-channel.ts";

const CHANNEL = "coordinator";

let bridgeOut: PassThrough; // 桥写出的帧（假宿主读）
let bridgeIn: PassThrough; // 喂给桥的帧（假宿主写）

beforeEach(() => {
	resetSharedBridgeForTests();
	resetSharedChannelsForTests();
	bridgeOut = new PassThrough();
	bridgeIn = new PassThrough();
	setSharedBridgeForTests(
		new ExtensionBridge({
			readStream: () => bridgeIn,
			writeChunk: (chunk, callback) => {
				bridgeOut.write(chunk, () => callback(null));
			},
		}),
	);
});

afterEach(() => {
	bridgeOut.destroy();
	bridgeIn.destroy();
	resetSharedBridgeForTests();
	resetSharedChannelsForTests();
});

interface WireFrame {
	t?: string;
	channel?: string;
	data?: Record<string, unknown>;
}

/** 假宿主：把桥写出的 `__call` 帧按 responder 回 reply（与 app 侧同帧型）。 */
function startFakeHost(responder: (method: string) => unknown): () => void {
	let buffer = "";
	const onData = (chunk: Buffer) => {
		buffer += chunk.toString("utf8");
		let idx = buffer.indexOf("\n");
		while (idx !== -1) {
			const line = buffer.slice(0, idx);
			buffer = buffer.slice(idx + 1);
			if (line.trim().length > 0) handleLine(line);
			idx = buffer.indexOf("\n");
		}
	};
	const handleLine = (line: string) => {
		let frame: WireFrame;
		try {
			frame = JSON.parse(line) as WireFrame;
		} catch {
			return;
		}
		const data = frame.data;
		if (
			frame.t === "push" &&
			frame.channel === CHANNEL &&
			data &&
			typeof data.__call === "string" &&
			typeof data.invokeId === "string"
		) {
			const result = responder(data.__call) as Record<string, unknown>;
			const reply = {
				t: "push",
				channel: frame.channel,
				data: { ...result, invokeId: data.invokeId },
			};
			bridgeIn.write(`${JSON.stringify(reply)}\n`);
		}
	};
	bridgeOut.on("data", onData);
	return () => {
		bridgeOut.off("data", onData);
	};
}

/** 假宿主向桥内发 call 帧（fork RPC 宿主调扩展方法的帧型；invokeId 必带——
 * ServerChannel 对无 invokeId 的调用按 fork 语义不回包）。 */
function hostCall(method: string): void {
	const frame = {
		t: "call",
		id: `host-${Math.random().toString(36).slice(2, 8)}`,
		channel: CHANNEL,
		data: { __call: method, invokeId: `host-inv-${Math.random().toString(36).slice(2, 8)}` },
	};
	bridgeIn.write(`${JSON.stringify(frame)}\n`);
}

/** 等待桥写出一个 reply/push 帧（pong 布尔在 data 里；扩展回包帧型是 reply）。 */
function waitForReply(timeoutMs = 2_000): Promise<boolean> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("no reply frame within timeout")), timeoutMs);
		const onData = (chunk: Buffer) => {
			for (const line of chunk.toString("utf8").split("\n")) {
				if (!line.trim()) continue;
				let frame: WireFrame;
				try {
					frame = JSON.parse(line) as WireFrame;
				} catch {
					continue;
				}
				if (
					(frame.t === "reply" || frame.t === "push") &&
					frame.channel === CHANNEL &&
					frame.data &&
					typeof frame.data.pong === "boolean"
				) {
					clearTimeout(timer);
					bridgeOut.off("data", onData);
					resolve(frame.data.pong);
				}
			}
		};
		bridgeOut.on("data", onData);
	});
}

/** 短等待确认没有 reply 出现（替换处理器后旧 handler 失效）。 */
async function expectNoReply(withinMs = 200): Promise<void> {
	const hadReply = await waitForReply(withinMs).then(
		() => true,
		() => false,
	);
	expect(hadReply).toBe(false);
}

describe("shared channel（primary × attach，同一根桥）", () => {
	it("attach 复用属主 handle；host call 仍由属主的 ServerChannel handler 回答", async () => {
		const stopHost = startFakeHost((method) => (method === "ping" ? { pong: true } : {}));
		const primaryHandle = registerPrimaryChannel(CHANNEL);
		const { server } = createTypedChannel<{ methods: { ping: { params: Record<string, never>; return: { pong: boolean } } } }>(primaryHandle);
		server.handle("ping", () => ({ pong: true }));

		const attached = attachChannel(CHANNEL);
		expect(attached).toBe(primaryHandle);

		hostCall("ping");
		const pong = await waitForReply();
		expect(pong).toBe(true);
		stopHost();
	});

	it("primary 重复注册替换处理器（reload 语义）：旧 handler 失效，新 handler 回答", async () => {
		const stopHost = startFakeHost((method) => (method === "ping" ? { pong: true } : {}));
		const first = createTypedChannel<{ methods: { ping: { params: Record<string, never>; return: { pong: boolean } } } }>(
			registerPrimaryChannel(CHANNEL),
		);
		first.server.handle("ping", () => ({ pong: true }));
		// 清掉注册表缓存的第一次注册，模拟"同一次 reload 工厂重新执行"
		resetSharedChannelsForTests();
		const second = createTypedChannel<{ methods: { ping: { params: Record<string, never>; return: { pong: boolean } } } }>(
			registerPrimaryChannel(CHANNEL),
		);
		second.server.handle("ping", () => ({ pong: false }));

		hostCall("ping");
		const pong = await waitForReply();
		expect(pong).toBe(false);
		stopHost();
	});

	it("attach 先于 primary（扩展单独加载）时自建；primary 注册接管后 host call 有回答", async () => {
		const stopHost = startFakeHost((method) => (method === "ping" ? { pong: true } : {}));
		const attached = attachChannel(CHANNEL);
		expect(attached.name).toBe(CHANNEL);

		const primaryHandle = registerPrimaryChannel(CHANNEL);
		const { server } = createTypedChannel<{ methods: { ping: { params: Record<string, never>; return: { pong: boolean } } } }>(primaryHandle);
		server.handle("ping", () => ({ pong: true }));

		hostCall("ping");
		const pong = await waitForReply();
		expect(pong).toBe(true);
		stopHost();
	});

	it("属主替换后，attach 侧早前持有的 handle 的 client.call 仍工作（entry 不变）", async () => {
		const stopHost = startFakeHost((method) => (method === "ping" ? { pong: true } : {}));
		registerPrimaryChannel(CHANNEL);
		const attachedHandle = attachChannel(CHANNEL);
		const client = createTypedChannel<{ methods: { ping: { params: Record<string, never>; return: { pong: boolean } } } }>(attachedHandle).client;

		// 属主 reload（替换处理器 + 换 handle）：entry 与 pending 表保持不变
		resetSharedChannelsForTests();
		const reloaded = createTypedChannel<{ methods: { ping: { params: Record<string, never>; return: { pong: boolean } } } }>(
			registerPrimaryChannel(CHANNEL),
		);
		reloaded.server.handle("ping", () => ({ pong: true }));

		const reply = (await client.call("ping", {})) as { pong: boolean };
		expect(reply.pong).toBe(true);
		stopHost();
	});

	it("坏语义对照：如果 attach 走替换（bridge.registerChannel），属主 handler 会被清空", async () => {
		const stopHost = startFakeHost((method) => (method === "ping" ? { pong: true } : {}));
		const primaryHandle = registerPrimaryChannel(CHANNEL);
		const { server } = createTypedChannel<{ methods: { ping: { params: Record<string, never>; return: { pong: boolean } } } }>(primaryHandle);
		server.handle("ping", () => ({ pong: true }));

		// 直接走 bridge.registerChannel（即修复前的 attach 行为）→ 处理器被清空
		const { getSharedBridge } = await import("../../../../extensions/_compat/bridge");
		getSharedBridge().registerChannel(CHANNEL);

		hostCall("ping");
		await expectNoReply();
		stopHost();
	});
});

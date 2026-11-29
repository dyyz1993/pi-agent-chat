/**
 * 远程（remote-agent-child）桥的 app 侧 TCP 监听。
 *
 * 本地 runtime 的桥走 fd 3（spawn 的第 4 根 stdio 管道）；远程 runtime 经
 * plain `ssh <target> <cmd>` 起远端 CLI 时只有 3 根 stdio，桥帧改走 TCP：
 * app 在 127.0.0.1 上随机端口监听，ssh 命令带 `-R 127.0.0.1:<port>:127.0.0.1:<port>`
 * 反向转发，远端 `extensions/_compat/bridge.ts` 按 `PI_AGENT_CHAT_BRIDGE`
 * 环境变量连本机回环地址（见 extensions/_compat/README.md「桥协议」）。
 *
 * 连接规则（有界，防失控）：
 *  - 只有第一个连入的连接成为桥传输；多余连接立即销毁并 warn 一次（一个会话
 *    一个远端 CLI）；
 *  - close() 销毁桥连接、关监听；不接受 close 之后再连入的连接。
 */

import { createServer, type Server } from "node:net";
import { once } from "node:events";
import type { Socket } from "node:net";

import { createLogger } from "../../lib/logger";
import type { BridgeTransport } from "./upstream-bridge";

const log = createLogger("upstream-client");

export interface TcpBridgeListener {
  /** 实际监听端口（127.0.0.1 绑定）。 */
  readonly port: number;
  /** 第一个连入的连接（桥传输）；未连入前为 null。 */
  readonly transport: BridgeTransport | null;
  /** 等到第一个连接连入（start 的握手等待用）；超时以明确错误拒绝。 */
  waitForConnection(timeoutMs: number): Promise<BridgeTransport>;
  /** 销毁桥连接并关闭监听；幂等。 */
  close(): Promise<void>;
}

export function startTcpBridgeListener(port = 0): Promise<TcpBridgeListener> {
  return new Promise((resolveListener, rejectListener) => {
    const server: Server = createServer();
    let bridgeSocket: Socket | null = null;
    let transport: BridgeTransport | null = null;
    let waiters: Array<{
      resolve: (transport: BridgeTransport) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];
    let warnedExtraConnection = false;
    let closed = false;

    const settleWaiters = (value: BridgeTransport | null, error?: Error): void => {
      const current = waiters;
      waiters = [];
      for (const waiter of current) {
        clearTimeout(waiter.timer);
        if (value) waiter.resolve(value);
        else waiter.reject(error ?? new Error("bridge listener closed"));
      }
    };

    server.on("connection", (socket: Socket) => {
      if (closed || transport) {
        if (transport && !closed && !warnedExtraConnection) {
          warnedExtraConnection = true;
          log.warn("[upstream] bridge listener rejected an extra connection");
        }
        socket.destroy();
        return;
      }
      bridgeSocket = socket;
      socket.setEncoding("utf8");
      // 连接先到、消费者后挂（start() 等 get_state 就绪后才 attachBridgeTransport）：
      // 远端在扩展工厂里就连进来并发出 hello 帧，没有 data 监听时这些帧会被直接丢弃——
      // 通道全部显示"未加载"（2026-11-29 真实主机实测；本机 fd 3 管道与假 ssh 的时序
      // 刚好避开了它）。所以从连入那一刻起就挂一个缓冲监听，消费者挂上时先回放。
      // 不能靠 socket.pause()：Bun 下已读入的帧照样会被消费掉（实测 bytesRead=523、回放 0 帧）。
      let consumer: ((chunk: string) => void) | null = null;
      const buffered: string[] = [];
      socket.on("data", (chunk: string) => {
        if (consumer) consumer(chunk);
        else buffered.push(chunk);
      });
      transport = {
        write: (chunk: string) => socket.write(chunk),
        on: (event: string, listener: (...args: unknown[]) => void) => {
          if (event !== "data") {
            socket.on(event, (...socketArgs: unknown[]) => listener(...socketArgs));
            return;
          }
          if (consumer) throw new Error("bridge transport supports a single data listener");
          consumer = (chunk) => listener(chunk);
          for (const chunk of buffered.splice(0)) listener(chunk);
        },
      };
      settleWaiters(transport);
    });

    server.on("error", (err: Error) => {
      if (closed) return;
      closed = true;
      settleWaiters(null, err);
      rejectListener(err);
    });

    // 端口 0（缺省）→ 内核分配随机可用端口；显式端口用于受约束环境/测试模拟。
    // 只绑回环，不暴露到局域网。
    server.listen(port, "127.0.0.1");
    once(server, "listening").then(
      () => {
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        resolveListener({
          port,
          get transport() {
            return transport;
          },
          waitForConnection(timeoutMs: number): Promise<BridgeTransport> {
            if (transport) return Promise.resolve(transport);
            if (closed) {
              return Promise.reject(new Error("bridge listener closed before connection"));
            }
            return new Promise((resolve, reject) => {
              const timer = setTimeout(() => {
                waiters = waiters.filter((entry) => entry.timer !== timer);
                reject(
                  new Error(`bridge tcp connection did not arrive within ${timeoutMs}ms`),
                );
              }, timeoutMs);
              waiters.push({ resolve, reject, timer });
            });
          },
          close(): Promise<void> {
            if (closed) return Promise.resolve();
            closed = true;
            settleWaiters(null);
            if (bridgeSocket) {
              bridgeSocket.destroy();
              bridgeSocket = null;
              transport = null;
            }
            return new Promise((resolve) => {
              server.close(() => resolve());
            });
          },
        });
      },
      (err: unknown) => {
        rejectListener(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

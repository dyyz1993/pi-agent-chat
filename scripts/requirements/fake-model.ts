/**
 * 起一个「剧本假模型」服务（零 token），给实验环境用：lab-setup.ts 的 --mock 指向它。
 * 用法：bun scripts/requirements/fake-model.ts [--port 0]
 * 启动后打印一行 JSON：{"baseUrl":"http://127.0.0.1:<端口>"}
 */
import { startRequirementsFakeModel } from "../../test/helpers/requirements-fake-model.ts";

const portArg = process.argv.indexOf("--port");
const port = portArg >= 0 ? Number(process.argv[portArg + 1]) : 0;
if (!Number.isInteger(port) || port < 0) {
  console.error("用法: bun scripts/requirements/fake-model.ts [--port 0]");
  process.exit(2);
}

const model = await startRequirementsFakeModel({ port });
console.log(JSON.stringify({ baseUrl: model.baseUrl }));

import { spawn } from "node:child_process";

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: "inherit", windowsHide: true });
    child.once("error", () => reject(new Error("Docker is unavailable")));
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`docker ${args.join(" ")} failed with code ${String(code)}`));
    });
  });
}

await run(["compose", "config", "--quiet"]);
await run(["build", "--check", "."]);
process.stdout.write(
  `${JSON.stringify({ composeConfig: "passed", dockerBuildCheck: "passed" })}\n`,
);

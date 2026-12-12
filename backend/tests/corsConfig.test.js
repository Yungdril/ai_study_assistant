const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn } = require("node:child_process");

const backendDir = path.resolve(__dirname, "..");
let nextPort = 43000;

function baseEnvironment(overrides = {}) {
  return {
    ...process.env,
    FRONTEND_URL: "",
    SELF_URL: "",
    PORT: String(nextPort++),
    ...overrides,
  };
}

async function startServer(overrides) {
  const environment = baseEnvironment(overrides);
  const child = spawn(process.execPath, ["server.js"], {
    cwd: backendDir,
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { output += chunk.toString(); });

  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`server exited before startup\n${output}`);
      }
      try {
        await fetch(`http://127.0.0.1:${environment.PORT}/`);
        return { child, port: Number(environment.PORT), output };
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    throw new Error(`server startup timed out\n${output}`);
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  await new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill("SIGTERM");
  });
}

async function requestRoot(port, origin) {
  return fetch(`http://127.0.0.1:${port}/`, {
    headers: { Origin: origin },
  });
}

async function run() {
  // Local development without FRONTEND_URL keeps the historical localhost
  // allow-list and rejects an unrelated origin.
  let server = await startServer({ NODE_ENV: "development" });
  try {
    assert.equal((await requestRoot(server.port, "http://localhost:5173")).status, 200);
    assert.equal((await requestRoot(server.port, "https://unconfigured.example")).status, 403);
  } finally {
    await stopServer(server.child);
  }

  // Production without FRONTEND_URL must fail before listening.
  const missing = spawn(process.execPath, ["server.js"], {
    cwd: backendDir,
    env: baseEnvironment({ NODE_ENV: "production", FRONTEND_URL: "" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let missingOutput = "";
  missing.stdout.on("data", (chunk) => { missingOutput += chunk.toString(); });
  missing.stderr.on("data", (chunk) => { missingOutput += chunk.toString(); });
  const missingCode = await new Promise((resolve) => missing.once("exit", resolve));
  assert.notEqual(missingCode, 0);
  assert.match(missingOutput, /FRONTEND_URL must be configured/);

  // A single configured origin is accepted and an unconfigured origin is not.
  server = await startServer({
    NODE_ENV: "production",
    FRONTEND_URL: "https://staging.example",
  });
  try {
    assert.equal((await requestRoot(server.port, "https://staging.example")).status, 200);
    assert.equal((await requestRoot(server.port, "https://other.example")).status, 403);
  } finally {
    await stopServer(server.child);
  }

  // Comma-separated origins are trimmed and independently accepted.
  server = await startServer({
    NODE_ENV: "production",
    FRONTEND_URL: " https://one.example,https://two.example ",
  });
  try {
    assert.equal((await requestRoot(server.port, "https://one.example")).status, 200);
    assert.equal((await requestRoot(server.port, "https://two.example")).status, 200);
    assert.equal((await requestRoot(server.port, "https://three.example")).status, 403);
  } finally {
    await stopServer(server.child);
  }

  console.log("corsConfig.test.js: all assertions passed");
}

module.exports = run();

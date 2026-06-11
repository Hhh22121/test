module.exports = {
  apps: [{
    name: "deepbook-arb",
    script: "src/index.ts",
    interpreter: "bun",
    env: { DRY_RUN: "true" },
    max_restarts: 10,
    restart_delay: 5000,
    out_file: "logs/out.log",
    error_file: "logs/err.log",
  }],
};

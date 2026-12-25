/** Runner settings for a worker that reports the given messages, then settles. */
export function replayWorkerSettings(messages: object[]): Record<string, string> {
  const code = `
    process.stdin.once("data", () => {
      for (const message of ${JSON.stringify(messages)}) console.log(JSON.stringify({ type: "message_end", message }));
      console.log(JSON.stringify({ type: "agent_settled" }));
    });
  `;
  return {
    PI_SUBAGENT_PI_COMMAND: process.execPath,
    PI_SUBAGENT_PI_ARGS_PREFIX: JSON.stringify(["-e", code, "--"]),
  };
}

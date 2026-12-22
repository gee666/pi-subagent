// Scripted workers model one duplex event stream with process.stdin and stdout.
if (process.env.PI_SUBAGENT_CHANNEL && process.argv.includes("/pi-subagent-worker") && !process.env.PI_REAL_WORKER) {
  const socket = new (require("node:net").Socket)();
  const write = socket.write.bind(socket);
  const end = socket.end.bind(socket);
  // tsx inspects stdout during preload, before its loader lets the socket send hello.
  // Connect on actual I/O so startup doesn't run down the supervisor's hello timeout.
  let started = false;
  function connect() {
    if (started) return;
    started = true;
    socket.connect(process.env.PI_SUBAGENT_CHANNEL.replace(/^@/, "\0"));
    write(JSON.stringify({ key: process.env.PI_SUBAGENT_KEY, pid: process.pid }) + "\n");
  }
  socket.on("newListener", (event) => {
    if (event === "data" || event === "readable") connect();
  });
  socket.on("error", () => socket.destroy());
  socket.write = (...args) => {
    connect();
    return write(...args);
  };
  socket.end = (...args) => {
    connect();
    return end(...args);
  };
  Object.defineProperties(process, { stdin: { value: socket }, stdout: { value: socket } });
}

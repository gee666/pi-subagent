// Existing scripted workers model one duplex event stream with process.stdin and stdout.
// Connect those fixture streams to the real supervisor instead of starting Pi.
if (process.env.PI_SUBAGENT_CHANNEL && process.argv.includes('/pi-subagent-worker') && !process.env.PI_REAL_WORKER) {
  const socket = require('node:net').connect(process.env.PI_SUBAGENT_CHANNEL.replace(/^@/,'\0'));
  socket.write(JSON.stringify({key: process.env.PI_SUBAGENT_KEY, pid: process.pid}) + '\n');
  socket.on('error', () => socket.destroy());
  Object.defineProperties(process, { stdin: {value: socket}, stdout: {value: socket} });
}

// Run inside a development container by devcopy.sh (node -e): asks production's PostgreSQL, as each of its logins, whether it would even
// let this address try a password. Prints "<login> refused|unreachable|ADMITTED" per login. No password is used or needed: an "R" answer
// means pg_hba.conf admits the address, an "E" or no connection means it does not.
const net = require("node:net");
const [host, ...logins] = process.argv.slice(1);
const probe = (user) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port: 5432, timeout: 4000 });
    const end = (answer) => {
      socket.destroy();
      resolve(`${user} ${answer}`);
    };
    socket.on("connect", () => {
      const body = Buffer.from(`user\0${user}\0database\0ebooktrivia\0\0`);
      const head = Buffer.alloc(8);
      head.writeInt32BE(body.length + 8, 0);
      head.writeInt32BE(196608, 4);
      socket.write(Buffer.concat([head, body]));
    });
    socket.on("data", (data) => end(data[0] === 0x52 ? "ADMITTED" : "refused"));
    socket.on("timeout", () => end("unreachable"));
    socket.on("error", () => end("unreachable"));
    socket.on("close", () => end("refused"));
  });
Promise.all(logins.map(probe)).then((lines) => console.log(lines.join("\n")));

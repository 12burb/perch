/**
 * A dev server with a large answer, in a process of its own: what it has handed over is then not in
 * the memory of the test, and the runner finds it where it runs. It writes to its sockets itself,
 * because Bun's own server would take all of the answer off its hands at once.
 *
 *   bun flood-server.ts     prints its port; `/` is 200 MB, `/handed-over` how much of it has gone
 */
import { type AddressInfo, createServer } from "node:net";

const SIZE = 200 * 1024 * 1024;
const piece = Buffer.alloc(64 * 1024, 7);
let handedOver = 0;

const server = createServer((socket) => {
  socket.on("error", () => {});
  socket.once("data", (asked) => {
    const head = (length: number) => `HTTP/1.1 200 OK\r\ncontent-length: ${length}\r\n\r\n`;
    if (String(asked).startsWith("GET /handed-over")) {
      const said = String(handedOver);
      return void socket.end(`${head(said.length)}${said}`);
    }
    socket.write(head(SIZE));
    const more = () => {
      while (handedOver < SIZE) {
        handedOver += piece.byteLength;
        if (!socket.write(piece)) return void socket.once("drain", more);
      }
      socket.end();
    };
    more();
  });
});
server.listen(0, "127.0.0.1", () => console.log((server.address() as AddressInfo).port));

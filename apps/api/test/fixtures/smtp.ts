/** A stand-in mail server, for the mail tests and for the browser's (scripts/e2e-server.ts). */

/** A mail server that accepts everything and keeps each message's DATA. */
export function fakeSmtp() {
  const messages: string[] = [];
  type State = { buffer: string; inData: boolean };
  const server = Bun.listen<State>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = { buffer: "", inData: false };
        socket.write("220 fake ESMTP\r\n");
      },
      data(socket, chunk) {
        const state = socket.data;
        state.buffer += chunk.toString();
        for (;;) {
          if (state.inData) {
            const end = state.buffer.indexOf("\r\n.\r\n");
            if (end < 0) return;
            messages.push(state.buffer.slice(0, end));
            state.buffer = state.buffer.slice(end + 5);
            state.inData = false;
            socket.write("250 queued\r\n");
            continue;
          }
          const newline = state.buffer.indexOf("\r\n");
          if (newline < 0) return;
          const line = state.buffer.slice(0, newline);
          state.buffer = state.buffer.slice(newline + 2);
          const verb = line.slice(0, 4).toUpperCase();
          if (verb === "EHLO") socket.write("250-fake\r\n250 8BITMIME\r\n");
          else if (verb === "DATA") {
            state.inData = true;
            socket.write("354 go ahead\r\n");
          } else if (verb === "QUIT") {
            socket.write("221 bye\r\n");
            socket.end();
            return;
          } else socket.write("250 ok\r\n");
        }
      },
    },
  });
  return { port: server.port, messages, stop: () => server.stop(true) };
}

/** Quoted-printable, undone: soft breaks joined and `=XX` escapes decoded. */
export function decoded(raw: string): string {
  return raw
    .replace(/=\r\n/g, "")
    .replace(/=([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

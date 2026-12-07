// Container healthcheck: prove the collector listener accepts TCP connections. TLS is not
// terminated here; the authoritative protocol proof is the signed `/healthz` from an operator.
import fs from "node:fs";
import net from "node:net";

const socket = process.env.AUDIT_COLLECTOR_SOCKET;
if (socket) {
  process.exit(fs.existsSync(socket) ? 0 : 1);
}
const connection = net.connect(Number(process.env.AUDIT_COLLECTOR_PORT ?? 9443), "127.0.0.1");
connection.setTimeout(2000);
connection.once("connect", () => {
  connection.destroy();
  process.exit(0);
});
connection.once("timeout", () => process.exit(1));
connection.once("error", () => process.exit(1));

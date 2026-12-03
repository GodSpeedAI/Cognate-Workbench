// Real SEA server transport gate: a nobody-owned server, runner-owned caller,
// synthetic unknown operation. This proves peer identity and actor admission;
// it does not claim an actual successful settlement receipt.
import { expect, test } from "bun:test";
import { seaForgeCall } from "./support/sea-forge-raw.ts";

const required = process.env.COGNATE_REQUIRE_RECEIPT_PEER === "1";
const live = required ? test : test.skip;
live("J-SEA-RECEIPT-PEER: relay checks a distinct real SEA peer before the receipt request", async () => {
  const bin = process.env.SEA_FORGE_RECEIPT_BIN;
  const socket = process.env.RECEIPT_TEST_SOCKET;
  const uid = process.env.RECEIPT_TEST_SERVICE_UID;
  if (!bin || !socket || !uid) throw new Error("required distinct-UID receipt fixture is incomplete");
  const actor = { actor_id: "cognate-service", role: "service" };
  const request = (id: string) => JSON.stringify({ verb: "authority_settle_receipt", operation_id: "synthetic-unknown", request_id: id, actor }) + "\n";
  const invoke = async (expected: string, id: string) => {
    const child = Bun.spawn([bin, "receipt-relay", "--socket", socket, "--server-uid", expected], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: {} });
    child.stdin.write(request(id)); child.stdin.end();
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code };
  };
  const wrong = [1, 2, 3].find((candidate) => candidate !== Number(uid) && candidate !== process.getuid!());
  if (wrong === undefined) throw new Error("no distinct wrong UID available");
  const denied = await invoke(String(wrong), "receipt-peer-wrong");
  expect(denied.code).not.toBe(0);
  expect(denied.stdout).toBe("");
  expect(denied.stderr).toContain("server peer UID does not match");
  const absent = await seaForgeCall(socket, { verb: "request_get_status", request_id: "receipt-peer-wrong", actor });
  expect(absent).toMatchObject({ status: "unknown" });
  const refused = await invoke(uid, "receipt-peer-real");
  expect(refused.code).not.toBe(0);
  expect(refused.stdout).toBe("");
  expect(refused.stderr).toContain("settlement outcome may be committed");
  const status = await seaForgeCall(socket, { verb: "request_get_status", request_id: "receipt-peer-real", actor });
  expect(status).toMatchObject({ status: "completed", outcome: null, outcome_withheld: true });
}, 30_000);

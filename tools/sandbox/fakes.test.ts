import { expect, test } from "bun:test";
import { FakeProvider } from "./fakes";

test("a fake nobody called fails", async () => {
  await expect(new FakeProvider().close()).rejects.toThrow("never called");
});
test("a fake that should stay untouched fails when called", async () => {
  const fake = new FakeProvider();
  await fetch(`${fake.url}/v1/messages`, { method: "POST", body: '{"model":"m"}' });
  await expect(fake.close("untouched")).rejects.toThrow("was called");
});

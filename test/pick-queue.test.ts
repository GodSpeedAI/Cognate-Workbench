import { expect, test } from "bun:test";
import { pickQueue } from "../src/ui/browser/pickQueue.ts";

const settle = () => Bun.sleep(5);
function world() {
  const asked: string[] = [];
  const shown: string[] = [];
  const answers: ((error?: Error) => void)[] = [];
  const queue = pickQueue<string>({
    ask: (steps) => {
      const name = JSON.stringify(steps);
      asked.push(name);
      return new Promise((done, refuse) => answers.push((error) => (error ? refuse(error) : done(name))));
    },
    show: (answer) => shown.push(answer),
    failed: (error) => shown.push(error.message),
  });
  return { asked, shown, answers, queue };
}
const down = { by: 1 } as const;

test("steps wait until inspecting is on, then go one request at a time and in order", async () => {
  const w = world();
  w.queue.add({ x: 1, y: 2 });
  await settle();
  expect(w.asked).toEqual([]);
  w.queue.ready();
  w.queue.add(down);
  w.queue.add(down);
  await settle();
  expect(w.asked).toEqual(['[{"x":1,"y":2}]']);
  w.answers[0]!();
  await settle();
  expect(w.asked[1]).toBe('[{"by":1},{"by":1}]');
  w.answers[1]!(new Error("not now"));
  await settle();
  w.queue.add(down);
  await settle();
  w.answers[2]!();
  await settle();
  // The first answer came when the person was further on already.
  expect(w.shown).toEqual(["not now", '[{"by":1}]']);
});

test("after a stop neither what waited nor a late answer arrives", async () => {
  const w = world();
  w.queue.ready();
  w.queue.add(down);
  w.queue.add(down);
  w.queue.stop();
  w.answers[0]!();
  await settle();
  expect(w.asked).toHaveLength(1);
  expect(w.shown).toEqual([]);
});

test("a key held down long loses no step", async () => {
  const w = world();
  for (let i = 0; i < 60; i += 1) w.queue.add(down);
  w.queue.ready();
  await settle();
  w.answers[0]!();
  await settle();
  w.answers[1]!();
  await settle();
  expect(w.asked.map((one) => (JSON.parse(one) as unknown[]).length)).toEqual([50, 10]);
  expect(w.shown).toHaveLength(1);
});

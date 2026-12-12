import { expect, test } from "bun:test";
import { keyedList } from "../public/ui/list.js";

test("reordering a list moves only the displaced row and discards removed keys", () => {
  const nodes: HTMLElement[] = [];
  const moves: HTMLElement[] = [];
  const create = () => {
    const node = { remove() {
      const at = nodes.indexOf(node);
      if (at >= 0) nodes.splice(at, 1);
    } } as HTMLElement;
    return node;
  };
  const parent = {
    children: Object.assign(nodes, { item: (i: number) => nodes[i] ?? null }),
    insertBefore(node: HTMLElement, before: HTMLElement | null) {
      node.remove();
      nodes.splice(before ? nodes.indexOf(before) : nodes.length, 0, node);
      moves.push(node);
    },
  } as unknown as HTMLElement;
  const first = keyedList(parent, [1, 2, 3], create);
  moves.length = 0;
  keyedList(parent, [1, 2, 3], create);
  expect(moves).toHaveLength(0);
  const next = keyedList<number, HTMLElement>(parent, [3, 1], create);
  expect(moves).toHaveLength(1);
  expect(moves[0]).toBe(first.get(3)!);
  expect(nodes[1]).toBe(first.get(1)!);
  expect(next.has(2)).toBe(false);
  expect(nodes).toHaveLength(2);
});

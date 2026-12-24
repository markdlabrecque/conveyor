export class Stack {
  #items = [];
  push(item) { this.#items.push(item); }
  pop() { return this.#items.pop(); }
  /** The top item, without removing it. */
  peek() { return this.#items.at(-1); }
  get size() { return this.#items.length; }
}

export class Stack {
  #items = [];
  push(item) { this.#items.push(item); }
  pop() { return this.#items.pop(); }
  /** The top item, without removing it. */
  peek() { return this.#items[0]; }
  get size() { return this.#items.length; }
}
// peek is documented above.

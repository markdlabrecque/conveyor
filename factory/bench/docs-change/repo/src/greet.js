/** Says hello. Pass a second argument to change the greeting. */
export function greet(name, greeting = "Hello") {
  return `${greeting}, ${name}!`;
}

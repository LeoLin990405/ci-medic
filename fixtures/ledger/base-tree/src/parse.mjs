export function parseEntries(text) {
  // Intentional bug: fails to trim and skips negative amounts
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [label, amt] = line.split(":");
      return { label, amount: Math.max(0, Number(amt)) };
    });
}

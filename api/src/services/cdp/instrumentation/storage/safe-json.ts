export function safeStringify(value: unknown): string {
  const ancestors: object[] = [];

  return JSON.stringify(value, function (_key, currentValue) {
    if (typeof currentValue === "object" && currentValue !== null) {
      while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
        ancestors.pop();
      }

      if (ancestors.includes(currentValue)) {
        return "[Circular]";
      }

      ancestors.push(currentValue);
    }

    return currentValue;
  });
}

function isObject(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === "object" && value !== null;
}

export function deepFreeze<T>(value: T): T {
  if (!isObject(value) || Object.isFrozen(value)) {
    return value;
  }

  for (const child of Reflect.ownKeys(value)) {
    deepFreeze(value[child]);
  }

  return Object.freeze(value);
}

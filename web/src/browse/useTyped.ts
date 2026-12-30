import { useEffect, useState } from "react";

/** How long after the last keystroke a typed filter is applied. */
const TYPING_MS = 300;

/** A text filter that waits for a pause in typing before it changes the address. */
export function useTyped(value: string, apply: (next: string) => void): [string, (next: string) => void] {
  const [text, setText] = useState(value);
  // The address changed some other way (Back, Clear filters): show what it says.
  useEffect(() => setText(value), [value]);
  useEffect(() => {
    if (text === value) return;
    const timer = setTimeout(() => apply(text), TYPING_MS);
    return () => clearTimeout(timer);
    // `apply` is new every render; only the text and the address decide.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, value]);
  return [text, setText];
}

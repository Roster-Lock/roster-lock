import { useEffect, useRef } from "react";
import { setBackHandler } from "../bridge";

// Registers what the host's Back does while this page is mounted. Return
// true when handled; false lets the host leave the matchmaker page. The
// handler must answer synchronously - start any async work (a leave
// request) and return true straight away. Always calls the latest
// `handler`, so it can read current state without re-registering.
export function useBackHandler(handler: () => boolean): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const registered = () => ref.current();
    setBackHandler(registered);
    return () => setBackHandler(null);
  }, []);
}

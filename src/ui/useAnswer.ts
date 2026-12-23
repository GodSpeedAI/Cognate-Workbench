import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { errorText } from "./workbench/data.ts";

export type SendAnswer = (approved: boolean) => Promise<void>;

/** One person's answer to one request (give the card the request's id as its `key`).
 *  The page can show a request a moment before the server waits for its answer: until then there is no `send`, and the
 *  answer is kept. It is sent once. If it could not be sent, the person is told and can answer again. */
export function useAnswer(send: SendAnswer | undefined) {
  const [answer, setAnswer] = useState<boolean>();
  const [error, setError] = useState<string>();
  const sent = useRef(false);
  const decide = useCallback((approved: boolean) => {
    setError(undefined);
    setAnswer((now) => now ?? approved);
  }, []);
  useEffect(() => {
    if (answer === undefined || !send || sent.current) return;
    sent.current = true;
    send(answer).catch((failure: unknown) => {
      sent.current = false;
      setAnswer(undefined);
      setError(errorText(failure));
    });
  }, [answer, send]);
  /** Enter allows, Escape refuses. Enter counts only on the card itself: a button or a link in it keeps its own. A key
   *  that is still held down from the last card is not an answer to this one. */
  const onKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.key !== "Enter" && e.key !== "Escape") return;
    if (e.repeat || (e.key === "Enter" && e.target !== e.currentTarget)) return;
    e.preventDefault();
    decide(e.key === "Enter");
  }, [decide]);
  return { decide, deciding: answer !== undefined, error, onKeyDown };
}

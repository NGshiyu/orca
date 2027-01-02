import { IHandlerCollection } from './Types';

/** Orca: nearly every sequence has one handler, and pushing onto an empty list reserves room for 17. */
export function addHandler<T>(handlers: IHandlerCollection<T>, ident: number, handler: T): T[] {
  const existing = handlers[ident];
  if (existing) {
    existing.push(handler);
    return existing;
  }
  return handlers[ident] = [handler];
}

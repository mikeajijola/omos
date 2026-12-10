export function subscribeCompanyEvents(
  _topics: string[],
  callback: (event: any) => void,
) {
  const listener = (event: any) => callback(event.detail);
  addEventListener("omos:host-event", listener);
  return () => removeEventListener("omos:host-event", listener);
}

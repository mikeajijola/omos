import { useEffect, useState } from "react";
export function useCompanyChangeVersion(_topics: string[]) {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const update = () => setVersion((v) => v + 1);
    addEventListener("omos:host-event", update);
    return () => removeEventListener("omos:host-event", update);
  }, []);
  return version;
}

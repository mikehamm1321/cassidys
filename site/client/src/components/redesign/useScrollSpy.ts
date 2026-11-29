import { useEffect, useState } from "react";

/**
 * Returns the id of the menu section currently in view, for the sticky
 * category bar on /menu. Pass the section ids in page order.
 *
 *   const active = useScrollSpy(["pizzas", "appetizers", "sandwiches", "salads"]);
 *   <a href="#pizzas" className={active === "pizzas" ? "is-active" : undefined}
 *      aria-current={active === "pizzas" ? "true" : undefined}>Pizzas</a>
 */
export function useScrollSpy(ids: string[]): string {
  const [active, setActive] = useState(ids[0]);
  const key = ids.join(",");

  useEffect(() => {
    const sections = ids
      .map((id) => document.getElementById(id))
      .filter((el): el is HTMLElement => el !== null);
    if (!sections.length || !("IntersectionObserver" in window)) return;

    const visible: Record<string, boolean> = {};
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          visible[entry.target.id] = entry.isIntersecting;
        });
        const first = sections.find((s) => visible[s.id]);
        if (first) setActive(first.id);
      },
      { rootMargin: "-30% 0px -60% 0px" },
    );
    sections.forEach((s) => observer.observe(s));
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return active;
}

import { useEffect, type RefObject } from "react";
import { prefersReducedMotion } from "../hooks/usePrefersReducedMotion.js";

/**
 * Lenis smooth scrolling and GSAP ScrollTrigger animations for the landing page.
 * Both libraries load with a dynamic import. Nothing runs if `enabled` is false
 * (the call screen) or if the user asks for reduced motion.
 *
 * Connection, as documented by Lenis: Lenis calls ScrollTrigger.update on each
 * scroll, and the GSAP ticker drives Lenis.
 */
export function useLandingMotion(
  rootRef: RefObject<HTMLElement | null>,
  enabled: boolean,
): void {
  useEffect(() => {
    if (
      !enabled ||
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function" ||
      prefersReducedMotion()
    ) {
      return;
    }

    let cancelled = false;
    let teardown: (() => void) | null = null;

    void Promise.all([import("lenis"), import("gsap"), import("gsap/ScrollTrigger")])
      .then(([lenisModule, gsapModule, scrollTriggerModule]) => {
        const root = rootRef.current;
        if (cancelled || !root) {
          return;
        }
        const Lenis = lenisModule.default;
        const { gsap } = gsapModule;
        const { ScrollTrigger } = scrollTriggerModule;
        gsap.registerPlugin(ScrollTrigger);

        const lenis = new Lenis({ autoRaf: false });
        lenis.on("scroll", ScrollTrigger.update);
        const tick = (time: number): void => {
          lenis.raf(time * 1000);
        };
        gsap.ticker.add(tick);
        gsap.ticker.lagSmoothing(0);

        const ctx = gsap.context(() => {
          // Headings and blocks fade up once when they enter the view.
          for (const el of gsap.utils.toArray<HTMLElement>("[data-reveal]")) {
            gsap.fromTo(
              el,
              { autoAlpha: 0, y: 32 },
              {
                autoAlpha: 1,
                y: 0,
                duration: 1.1,
                ease: "expo.out",
                scrollTrigger: { trigger: el, start: "top 85%", once: true },
              },
            );
          }

          // Pipeline story: one stage at a time.
          const steps = gsap.utils.toArray<HTMLElement>("[data-step]");
          const indicator = root.querySelector<HTMLElement>("[data-step-indicator]");
          steps.forEach((step, i) => {
            gsap.fromTo(
              step,
              { autoAlpha: 0.18, y: 40 },
              {
                autoAlpha: 1,
                y: 0,
                ease: "none",
                scrollTrigger: {
                  trigger: step,
                  start: "top 80%",
                  end: "top 45%",
                  scrub: 0.6,
                },
              },
            );
            ScrollTrigger.create({
              trigger: step,
              start: "top 55%",
              end: "bottom 55%",
              onToggle: (self) => {
                if (self.isActive && indicator) {
                  indicator.dataset.active = String(i);
                }
              },
            });
          });

          const progress = root.querySelector<HTMLElement>("[data-step-progress]");
          const track = root.querySelector<HTMLElement>("[data-step-track]");
          if (progress && track) {
            gsap.fromTo(
              progress,
              { scaleY: 0 },
              {
                scaleY: 1,
                ease: "none",
                transformOrigin: "top center",
                scrollTrigger: {
                  trigger: track,
                  start: "top 55%",
                  end: "bottom 55%",
                  scrub: true,
                },
              },
            );
          }

          // The hero copy moves up and fades a little as the page scrolls.
          const hero = root.querySelector<HTMLElement>("[data-hero-copy]");
          if (hero) {
            gsap.to(hero, {
              y: -60,
              autoAlpha: 0.2,
              ease: "none",
              scrollTrigger: { trigger: hero, start: "top top", end: "bottom top", scrub: true },
            });
          }
        }, root);

        teardown = () => {
          ctx.revert();
          gsap.ticker.remove(tick);
          gsap.ticker.lagSmoothing(500, 33);
          lenis.destroy();
        };
      })
      .catch(() => {
        // Motion is optional. If the libraries do not load, the page stays static.
      });

    return () => {
      cancelled = true;
      teardown?.();
      teardown = null;
    };
  }, [enabled, rootRef]);
}

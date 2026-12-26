import { buttonPrimary, eyebrow, panel } from "../components/ui.js";
import { BENCH_NOTE, END_TO_END, PIPELINE_STAGES, TECH_GROUPS } from "./content.js";

export interface LandingSectionsProps {
  readonly onStartCall: () => void;
  readonly startDisabled: boolean;
}

/** The landing page below the hero: pipeline story, tech, and a last call to action. */
export function LandingSections({ onStartCall, startDisabled }: LandingSectionsProps) {
  return (
    <>
      <section
        aria-labelledby="pipeline-heading"
        data-testid="landing-pipeline"
        className="mx-auto max-w-6xl px-gutter py-section"
      >
        <div className="grid gap-12 md:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] md:gap-16">
          <div className="md:sticky md:top-32 md:self-start" data-reveal>
            <p className={eyebrow}>How one turn works</p>
            <h2
              id="pipeline-heading"
              className="mt-4 text-3xl font-semibold tracking-tight text-balance text-text"
            >
              Four stages, streamed end to end.
            </h2>
            <p className="mt-6 max-w-md text-lg text-muted">
              Audio flows through each stage as it arrives. No stage waits for the
              whole reply.
            </p>
            <ol
              data-step-indicator
              data-active="-1"
              aria-hidden="true"
              className="step-indicator mt-10 hidden gap-3 font-mono text-sm md:flex"
            >
              {PIPELINE_STAGES.map((stage) => (
                <li key={stage.id} className="rounded-pill border border-line px-3 py-1 text-muted">
                  {stage.name}
                </li>
              ))}
            </ol>
          </div>

          <div data-step-track className="relative">
            <div
              aria-hidden="true"
              className="absolute top-0 bottom-0 left-0 w-px bg-line"
            >
              <div data-step-progress className="h-full w-px bg-accent" />
            </div>
            <ol className="space-y-24 pl-8 md:space-y-40 md:pl-12">
              {PIPELINE_STAGES.map((stage) => (
                <li key={stage.id} data-step data-testid={`pipeline-step-${stage.id}`}>
                  <article>
                    <p className="font-mono text-sm text-accent">
                      {stage.index} <span className="text-muted">/ 04</span>
                    </p>
                    <h3 className="mt-3 text-2xl font-semibold tracking-tight text-text">
                      {stage.name}
                      <span className="ml-3 text-lg font-normal text-muted">{stage.provider}</span>
                    </h3>
                    <p className="mt-4 max-w-xl text-lg text-muted">{stage.summary}</p>
                    <dl className="mt-8 flex flex-wrap items-end gap-x-10 gap-y-4">
                      <div>
                        <dt className={eyebrow}>{stage.metric.label}, median</dt>
                        <dd className="mt-1 font-mono text-3xl text-text tabular-nums">
                          {stage.metric.median}
                        </dd>
                      </div>
                      <div>
                        <dt className={eyebrow}>p90</dt>
                        <dd className="mt-1 font-mono text-xl text-muted tabular-nums">
                          {stage.metric.p90}
                        </dd>
                      </div>
                      <div>
                        <dt className={eyebrow}>sample</dt>
                        <dd className="mt-1 font-mono text-xl text-muted tabular-nums">
                          n = {stage.metric.n}
                        </dd>
                      </div>
                    </dl>
                  </article>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </section>

      <section
        aria-labelledby="results-heading"
        data-testid="landing-results"
        className="mx-auto max-w-6xl px-gutter pb-section"
      >
        <div data-reveal>
          <p className={eyebrow}>Measured</p>
          <h2 id="results-heading" className="mt-4 text-3xl font-semibold tracking-tight text-text">
            End to end.
          </h2>
        </div>
        <ul className="mt-12 grid gap-4 md:grid-cols-3">
          {END_TO_END.map((m) => (
            <li key={m.detail} data-reveal className={`${panel} p-6`}>
              <p className="text-base text-text">{m.label}</p>
              <p className={`${eyebrow} mt-1`}>{m.detail}</p>
              <p className="mt-8 font-mono text-3xl text-text tabular-nums">{m.median}</p>
              <p className="mt-2 font-mono text-sm text-muted tabular-nums">
                median · p90 {m.p90} · n = {m.n}
              </p>
            </li>
          ))}
        </ul>
        <p className="mt-6 max-w-3xl text-sm text-muted">{BENCH_NOTE}</p>
      </section>

      <section
        aria-labelledby="tech-heading"
        data-testid="landing-tech"
        className="mx-auto max-w-6xl border-t border-line px-gutter py-section"
      >
        <div data-reveal>
          <p className={eyebrow}>Stack</p>
          <h2 id="tech-heading" className="mt-4 text-3xl font-semibold tracking-tight text-text">
            TypeScript from the mic to the model.
          </h2>
        </div>
        <div className="mt-12 grid gap-10 md:grid-cols-3">
          {TECH_GROUPS.map((group) => (
            <div key={group.title} data-reveal>
              <h3 className="text-lg font-semibold text-text">{group.title}</h3>
              <ul className="mt-4 space-y-3 text-base text-muted">
                {group.items.map((item) => (
                  <li key={item} className="border-t border-line pt-3">
                    {item}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </section>

      <section
        aria-labelledby="cta-heading"
        data-testid="landing-cta"
        className="mx-auto flex max-w-6xl flex-col items-center px-gutter py-section text-center"
      >
        <h2
          id="cta-heading"
          data-reveal
          className="text-display font-semibold tracking-tighter text-text"
        >
          Say hello.
        </h2>
        <p data-reveal className="mt-6 max-w-md text-lg text-balance text-muted">
          The call uses your microphone. Interrupt it at any time.
        </p>
        <button
          type="button"
          data-testid="start-call-cta"
          data-orb-excite
          disabled={startDisabled}
          onClick={onStartCall}
          className={`${buttonPrimary} mt-10`}
        >
          Start a call
        </button>
      </section>

      <footer className="mx-auto max-w-6xl border-t border-line px-gutter py-10 text-sm text-muted">
        Amadeus voice agent. Figures from the project README.
      </footer>
    </>
  );
}

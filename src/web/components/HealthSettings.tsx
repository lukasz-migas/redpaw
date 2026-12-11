/**
 * The Health category of the settings (ADR 0023): which repo health checks run, grouped by the kind
 * of repo each runs on, with the thresholds that belong to a check next to it. Read from the
 * declarations in shared/health.ts, so a new check or language shows up here without a change.
 */

import { type ReactNode, useEffect, useState } from "react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  ECOSYSTEM_IDS,
  ECOSYSTEMS,
  type EcosystemId,
  HEALTH_INFO,
  type HealthCheckInfo,
  pinnedFloor,
} from "../../shared/health.ts";
import { type Config, HEALTH_CHECKS, type HealthCheckId } from "../../shared/types.ts";
import { Field, SELECT } from "./form.tsx";

/** Whether a check is turned on. */
function isOn(config: Config, id: HealthCheckId): boolean {
  return config.healthChecks.includes(id);
}

/** The config with a check turned on or off, the checks kept in the order results are listed in. */
export function withCheck(config: Config, id: HealthCheckId, on: boolean): Config {
  return { ...config, healthChecks: HEALTH_CHECKS.filter((other) => (other === id ? on : isOn(config, other))) };
}

const STALE_MONTHS: Record<string, string> = {
  "3": "3 months",
  "6": "6 months",
  "12": "a year",
  "24": "2 years",
};

/** A version floor, saved when the field loses focus, with a note when it pins none. */
function FloorInput({
  ecosystem,
  value,
  disabled,
  onSave,
}: {
  ecosystem: EcosystemId;
  value: string;
  disabled: boolean;
  onSave: (value: string) => void;
}) {
  const { label, floorPlaceholder } = ECOSYSTEMS[ecosystem];
  const [draft, setDraft] = useState(value);
  const ignored = value !== "" && pinnedFloor(value, ecosystem) === null;
  // a change saved elsewhere (another browser) shows up here
  useEffect(() => setDraft(value), [value]);
  return (
    <Field label="Pinned floor">
      <Input
        value={draft}
        placeholder={`Board's, or ${floorPlaceholder}`}
        aria-label={`${label} floor`}
        maxLength={40}
        disabled={disabled}
        className="font-mono text-xs"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => draft.trim() !== value && onSave(draft.trim())}
        aria-invalid={ignored}
      />
      {ignored && <span className="block text-xs text-warn">Sets no lower bound; the board's most common is used</span>}
    </Field>
  );
}

/** How old the newest tag may be before the release check warns. */
function StaleAfter({
  months,
  disabled,
  onChange,
}: {
  months: number;
  disabled: boolean;
  onChange: (months: number) => void;
}) {
  return (
    <Field label="Stale after">
      <select
        className={SELECT}
        value={String(months)}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
      >
        {/* a number set in the config file by hand is offered too */}
        {Object.entries({ [String(months)]: `${months} months`, ...STALE_MONTHS }).map(([value, name]) => (
          <option key={value} value={value}>
            {name}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** One check: its switch, what it looks for, and the threshold it takes, if any. */
function CheckRow({
  id,
  info,
  config,
  onSave,
}: {
  id: HealthCheckId;
  info: HealthCheckInfo;
  config: Config;
  onSave: (config: Config) => void;
}) {
  const on = isOn(config, id);
  let control: ReactNode = null;
  if (info.floor && info.ecosystem) {
    const { floorKey } = ECOSYSTEMS[info.ecosystem];
    control = (
      <FloorInput
        ecosystem={info.ecosystem}
        value={config[floorKey]}
        disabled={!on}
        onSave={(value) => onSave({ ...config, [floorKey]: value })}
      />
    );
  } else if (id === "release-age") {
    control = (
      <StaleAfter
        months={config.healthStaleMonths}
        disabled={!on}
        onChange={(healthStaleMonths) => onSave({ ...config, healthStaleMonths })}
      />
    );
  }
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5">
      <label className="flex min-w-0 flex-1 basis-56 cursor-pointer items-start gap-2.5">
        <input
          type="checkbox"
          className="mt-0.5 cursor-pointer"
          checked={on}
          onChange={(event) => onSave(withCheck(config, id, event.target.checked))}
        />
        <span className="min-w-0">
          <span className={cn("block text-sm", !on && "text-muted-foreground")}>{info.label}</span>
          <span className="block text-xs text-muted-foreground">{info.help}</span>
        </span>
      </label>
      {control && <div className="w-full sm:w-44">{control}</div>}
    </li>
  );
}

/** A set of checks that run on the same kind of repo, under a header that says which. */
function CheckGroup({
  title,
  note,
  ids,
  config,
  onSave,
}: {
  title: string;
  note: string;
  ids: HealthCheckId[];
  config: Config;
  onSave: (config: Config) => void;
}) {
  const active = ids.filter((id) => isOn(config, id)).length;
  return (
    <section className="overflow-hidden rounded-lg border">
      <header className="flex flex-wrap items-baseline justify-between gap-x-3 border-b bg-muted/40 px-3 py-2">
        <div className="min-w-0">
          <h3 className="text-sm font-medium">{title}</h3>
          <p className="text-xs text-muted-foreground">{note}</p>
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">
          {active} of {ids.length} on
        </span>
      </header>
      <ul className="divide-y">
        {ids.map((id) => (
          <CheckRow key={id} id={id} info={HEALTH_INFO[id]} config={config} onSave={onSave} />
        ))}
      </ul>
    </section>
  );
}

/**
 * Which repo health checks run (ADR 0023) and their thresholds. Checks that name a language run
 * only on repos redpaw recognises as that language, so each language has its own group.
 */
export function HealthSettings({ config, onSave }: { config: Config; onSave: (config: Config) => void }) {
  const idsOf = (ecosystem: EcosystemId | null) =>
    HEALTH_CHECKS.filter((id) => HEALTH_INFO[id].ecosystem === ecosystem);
  return (
    <>
      <p className="text-xs text-muted-foreground">
        Shown in the Health column of the Repositories tab and in a repository's Health tab, read from each clone's
        default branch as last fetched. Redpaw works out what a repository is from its files, so a check for one
        language only runs on repositories that use it.
      </p>
      <CheckGroup
        title="Every repository"
        note="Run on all repositories, whatever the language."
        ids={idsOf(null)}
        config={config}
        onSave={onSave}
      />
      {ECOSYSTEM_IDS.map((ecosystem) => (
        <CheckGroup
          key={ecosystem}
          title={`${ECOSYSTEMS[ecosystem].label} projects`}
          note={`Recognised by ${ECOSYSTEMS[ecosystem].detects}.`}
          ids={idsOf(ecosystem)}
          config={config}
          onSave={onSave}
        />
      ))}
    </>
  );
}

'use client';

import type { KioskAction } from '@iok/contracts';
import { useId } from 'react';
import { Select } from '@/components/ui/select';
import { useOrganizationReference } from '@/components/workforce/reference';
import { ACTION_LABEL, ALL_ACTIONS } from '@/lib/kiosk-admin';

/**
 * Work location names (active locations from the organization reference, which needs
 * `organization.read`). Without it, locations are shown generically and a location cannot be
 * chosen; the API still decides.
 */
export function useLocationNames(enabled = true) {
  const reference = useOrganizationReference(enabled);
  const locations = reference.data?.workLocations ?? [];
  const name = (id: string) =>
    locations.find((l) => l.id === id)?.name ??
    (reference.available ? 'Inactive or unknown location' : 'Work location');
  return { reference, locations, name };
}

export function LocationSelect({
  value,
  onChange,
  error,
  disabled,
  label = 'Work location',
  includeAll,
}: {
  value: string;
  onChange: (v: string) => void;
  error?: string | null;
  disabled?: boolean;
  label?: string;
  /** For a filter: an "All locations" choice. */
  includeAll?: boolean;
}) {
  const { reference, locations } = useLocationNames();
  if (!reference.available) {
    return (
      <p className="text-sm text-ink-muted">
        Work locations can be chosen with organization read access. Ask an administrator.
      </p>
    );
  }
  return (
    <Select
      label={label}
      value={value}
      disabled={disabled || reference.loading}
      error={error ?? undefined}
      onChange={(e) => onChange(e.target.value)}
      options={[
        {
          value: '',
          label: reference.loading ? 'Loading…' : includeAll ? 'All locations' : 'Choose…',
        },
        ...locations.map((l) => ({ value: l.id, label: l.name })),
      ]}
    />
  );
}

/** The actions a kiosk offers (at least one). Assignment policies still decide per Person. */
export function ActionsField({
  value,
  onChange,
  error,
  disabled,
}: {
  value: readonly KioskAction[];
  onChange: (v: KioskAction[]) => void;
  error?: string | null;
  disabled?: boolean;
}) {
  const legendId = useId();
  const errorId = useId();
  return (
    <fieldset aria-describedby={error ? errorId : undefined}>
      <legend id={legendId} className="text-sm font-medium text-ink">
        Actions offered on this kiosk
      </legend>
      <p className="text-xs text-ink-muted">
        Each person still sees only what their attendance policy allows.
      </p>
      <div className="mt-1 space-y-1">
        {ALL_ACTIONS.map((a) => (
          <label key={a} className="flex min-h-11 items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4"
              checked={value.includes(a)}
              disabled={disabled}
              aria-invalid={error ? true : undefined}
              onChange={(e) =>
                onChange(
                  e.target.checked
                    ? ALL_ACTIONS.filter((x) => x === a || value.includes(x))
                    : value.filter((x) => x !== a),
                )
              }
            />
            {ACTION_LABEL[a]}
          </label>
        ))}
      </div>
      {error ? (
        <p id={errorId} className="mt-1 text-sm text-danger-700">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

/** Network mode: only Flag is authorized (P4-D7); Refuse needs separate Owner authorization. */
export function NetworkModeNote() {
  return (
    <div className="text-sm">
      <p className="font-medium text-ink">Network check</p>
      <p className="text-ink-muted">
        Flag: actions from outside the location’s registered networks are recorded and flagged for
        review, never refused. Refusing them is not authorized.
      </p>
    </div>
  );
}

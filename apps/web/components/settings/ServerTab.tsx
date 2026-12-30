'use client';

import { useState } from 'react';
import Link from 'next/link';
import type {
  FixedServerSetting,
  ServerSetting,
} from '@shelvarr/services/server-settings/index';
import { useToast } from '@/components/ui/Toast';
import { saveServerSettings } from '@/lib/actions/server-settings';

const inputClass =
  'w-full bg-shelvarr-surface border border-shelvarr-border rounded-lg px-3 py-2 text-white placeholder-shelvarr-text-muted focus:outline-none focus:border-blue-500 disabled:opacity-50';

const SOURCE_LABEL: Record<ServerSetting['source'], string> = {
  saved: 'Saved here',
  environment: 'From environment',
  default: 'Default',
};

const UNITS: Array<[string, number]> = [
  ['day', 86400],
  ['hour', 3600],
  ['minute', 60],
];

/** "30 days", for a box that holds 2592000. */
function describeSeconds(raw: string): string {
  const seconds = Number(raw);
  if (!Number.isFinite(seconds)) return 'seconds';
  const unit = UNITS.find(([, size]) => seconds >= size);
  if (!unit) return 'seconds';
  const amount = Math.round((seconds / unit[1]) * 10) / 10;
  return `seconds (${amount} ${unit[0]}${amount === 1 ? '' : 's'})`;
}

export function ServerTab({
  initialSettings,
  fixed,
}: {
  initialSettings: ServerSetting[];
  fixed: FixedServerSetting[];
}) {
  const toast = useToast();
  const [settings, setSettings] = useState(initialSettings);
  /** Only what has been edited, so saving never pins a value nobody touched. */
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const changed = settings.filter(
    ({ name, value }) => edits[name] !== undefined && edits[name] !== value
  );
  const groups = [...new Set(settings.map((setting) => setting.group))];

  const save = async (changes: Record<string, string | null>, message: string) => {
    setBusy(true);
    try {
      const result = await saveServerSettings(changes);
      if (!result.ok) {
        setErrors(result.errors);
        toast.error('Nothing was saved. Check the highlighted settings.');
        return;
      }
      setSettings(result.settings);
      setErrors({});
      setEdits((current) =>
        Object.fromEntries(Object.entries(current).filter(([name]) => !(name in changes)))
      );
      toast.success(message);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not save the settings');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    void save(
      Object.fromEntries(changed.map(({ name }) => [name, edits[name] ?? null])),
      'Server settings saved'
    );
  };

  const renderInput = (setting: ServerSetting) => {
    const value = edits[setting.name] ?? setting.value;
    const edit = (next: string) => setEdits((current) => ({ ...current, [setting.name]: next }));
    const shared = {
      id: setting.name,
      disabled: busy,
      'aria-invalid': Boolean(errors[setting.name]),
      'aria-describedby': `${setting.name}-help`,
    };

    switch (setting.kind) {
      case 'flag':
        return (
          <input
            {...shared}
            type="checkbox"
            checked={value === 'true'}
            onChange={(event) => edit(String(event.target.checked))}
          />
        );
      case 'choice':
        return (
          <select
            {...shared}
            value={value}
            onChange={(event) => edit(event.target.value)}
            className={inputClass}
          >
            {setting.choices?.map((choice) => (
              <option key={choice} value={choice}>
                {choice}
              </option>
            ))}
          </select>
        );
      case 'number':
      case 'seconds':
        return (
          <div className="flex items-center gap-3">
            <input
              {...shared}
              type="number"
              min={setting.min}
              max={setting.max}
              value={value}
              onChange={(event) => edit(event.target.value)}
              className={`${inputClass} max-w-40`}
            />
            {setting.kind === 'seconds' && (
              <span className="text-sm text-shelvarr-text-muted">{describeSeconds(value)}</span>
            )}
          </div>
        );
      case 'text':
        return (
          <input
            {...shared}
            type="text"
            value={value}
            onChange={(event) => edit(event.target.value)}
            className={inputClass}
          />
        );
    }
  };

  return (
    <div className="max-w-3xl space-y-10">
      <form onSubmit={handleSubmit} noValidate className="space-y-8">
        <p className="text-sm text-shelvarr-text-muted">
          Changes apply straight away and survive a restart. A value saved here wins over the
          environment variable of the same name until you reset it. Accounts and mail are under{' '}
          <Link href="/settings/users" className="text-blue-400 hover:text-blue-300">
            Users
          </Link>
          .
        </p>

        {groups.map((group) => (
          <section key={group} className="space-y-3">
            <h2 className="text-lg font-semibold text-white">{group}</h2>
            <div className="bg-shelvarr-surface border border-shelvarr-border rounded-lg divide-y divide-shelvarr-border">
              {settings
                .filter((setting) => setting.group === group)
                .map((setting) => (
                  <div key={setting.name} className="p-4 space-y-2">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                      <label htmlFor={setting.name} className="text-sm font-medium text-white">
                        {setting.label}
                      </label>
                      <span className="text-xs text-shelvarr-text-muted">
                        {SOURCE_LABEL[setting.source]}
                        {setting.source === 'saved' && (
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={`Reset ${setting.label}`}
                            onClick={() =>
                              void save({ [setting.name]: null }, `${setting.label} reset`)
                            }
                            className="ml-2 text-blue-400 hover:text-blue-300 disabled:opacity-50"
                          >
                            Reset
                          </button>
                        )}
                      </span>
                    </div>
                    {renderInput(setting)}
                    <p id={`${setting.name}-help`} className="text-xs text-shelvarr-text-muted">
                      {errors[setting.name] && (
                        <span className="block text-red-400">{errors[setting.name]}</span>
                      )}
                      {setting.description}{' '}
                      <code className="font-mono inline-block">{setting.name}</code>
                    </p>
                  </div>
                ))}
            </div>
          </section>
        ))}

        <button
          type="submit"
          disabled={busy || changed.length === 0}
          className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm rounded-lg px-4 py-2"
        >
          {busy ? 'Saving…' : 'Save changes'}
        </button>
      </form>

      <section className="space-y-3">
        <div>
          <h2 className="text-lg font-semibold text-white">Set when the server starts</h2>
          <p className="text-sm text-shelvarr-text-muted mt-1">
            These are needed before Shelvarr can read its own settings. Change them in your compose
            file, then recreate the container.
          </p>
        </div>
        <dl className="bg-shelvarr-surface border border-shelvarr-border rounded-lg divide-y divide-shelvarr-border">
          {fixed.map((setting) => (
            <div
              key={setting.name}
              className="px-4 py-3 flex flex-col sm:flex-row sm:justify-between gap-x-4 gap-y-1 text-sm"
            >
              <dt className="text-white">
                {setting.description}
                <code className="block text-xs font-mono text-shelvarr-text-muted">
                  {setting.name}
                </code>
              </dt>
              <dd className="font-mono text-shelvarr-text-muted break-all">{setting.value}</dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}

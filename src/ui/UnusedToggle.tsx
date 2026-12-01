import { isEmptyChannel } from '../core/channels';
import { useConsole } from '../core/store';

/** Show or hide channels nobody has set up (one switch for routing, scenes and recall safes). */
export function UnusedToggle() {
  const s = useConsole();
  const hidden = s.channels.filter((c) => isEmptyChannel(s, c)).length;
  if (!hidden) return null;
  return (
    <button
      className={'unused-toggle' + (s.showUnusedChannels ? ' on' : '')}
      title="Unused channels: default name, no input, no plugins, no recordings. They always exist; this only lists them."
      onClick={() => s.update((st) => ({ showUnusedChannels: !st.showUnusedChannels }))}
    >
      {s.showUnusedChannels ? `Hide unused (${hidden})` : `Show unused (${hidden})`}
    </button>
  );
}

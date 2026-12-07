import { Asterisk, Blocks, Braces } from 'lucide-react';
import { providerNames, type AgentProvider } from '@/lib/hub';

const icons = { codex: Braces, opencode: Blocks, claude: Asterisk };

export function AgentIcon({
  provider,
  size = 16,
  labeled = false,
}: {
  provider: AgentProvider;
  size?: number;
  labeled?: boolean;
}) {
  const Icon = icons[provider];
  return (
    <Icon
      className={`chat-agent-icon ${provider}`}
      size={size}
      role={labeled ? 'img' : undefined}
      aria-label={labeled ? providerNames[provider] : undefined}
      aria-hidden={!labeled}
    />
  );
}

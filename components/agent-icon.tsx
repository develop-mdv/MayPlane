import { providerNames, type AgentProvider } from '@/lib/hub';

export function AgentIcon({
  provider,
  size = 16,
  labeled = false,
}: {
  provider: AgentProvider;
  size?: number;
  labeled?: boolean;
}) {
  return (
    // eslint-disable-next-line next/no-img-element -- These local SVGs are served directly at icon size.
    <img
      className="chat-agent-icon"
      src={`/agent-icons/${provider}.svg`}
      width={size}
      height={size}
      alt={labeled ? providerNames[provider] : ''}
    />
  );
}

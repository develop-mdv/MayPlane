export async function offerSshPasswordSave(
  {
    host,
    port,
    username,
    name,
  }: {
    host: string;
    port: number;
    username: string;
    name: string;
  },
  password: string,
) {
  const { PasswordCredential } = window as Window & {
    PasswordCredential?: new (data: {
      id: string;
      name: string;
      password: string;
    }) => Credential;
  };
  if (!password || !PasswordCredential || !navigator.credentials) return;
  const address = host.includes(':') ? `[${host}]` : host;
  try {
    await navigator.credentials.store(
      new PasswordCredential({
        id: `${username}@${address}:${port}`,
        name,
        password,
      }),
    );
  } catch {
    // Saving in the browser is optional. The SSH connection is already saved.
  }
}

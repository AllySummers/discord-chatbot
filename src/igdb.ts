interface IgdbCredentials {
  clientId: string;
  clientSecret: string;
}

interface TokenResponse {
  access_token?: unknown;
  expires_in?: unknown;
}

let cachedToken: { value: string; expiresAt: number } | undefined;
let pendingToken: Promise<string> | undefined;

const accessToken = async ({ clientId, clientSecret }: IgdbCredentials) => {
  if (!clientId || !clientSecret) {
    throw new Error('IGDB credentials are not configured.');
  }
  if (cachedToken && cachedToken.expiresAt > Date.now()) {
    return cachedToken.value;
  }
  if (pendingToken) {
    return pendingToken;
  }

  pendingToken = (async () => {
    const response = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'client_credentials',
      }),
    });
    if (!response.ok) {
      throw new Error(`IGDB authentication failed (${response.status}).`);
    }
    const body = (await response.json()) as TokenResponse;
    if (
      typeof body.access_token !== 'string' ||
      typeof body.expires_in !== 'number'
    ) {
      throw new TypeError('IGDB returned an invalid authentication response.');
    }
    cachedToken = {
      value: body.access_token,
      expiresAt: Date.now() + Math.max(0, body.expires_in - 60) * 1000,
    };
    return body.access_token;
  })();

  try {
    return await pendingToken;
  } finally {
    pendingToken = undefined;
  }
};

export const searchIgdbGames = async (
  credentials: IgdbCredentials,
  query: string,
  limit: number,
) => {
  const token = await accessToken(credentials);
  const escapedQuery = query.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  const response = await fetch('https://api.igdb.com/v4/games', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Client-ID': credentials.clientId,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'text/plain',
    },
    body: `search "${escapedQuery}"; fields name,slug,summary,first_release_date,rating,genres.name,platforms.name,cover.url; limit ${limit};`,
  });
  if (!response.ok) {
    throw new Error(`IGDB search failed (${response.status}).`);
  }
  const result: unknown = await response.json();
  if (!Array.isArray(result)) {
    throw new TypeError('IGDB returned an invalid game list.');
  }
  return result;
};

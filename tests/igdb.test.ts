import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchIgdbGames } from '../src/igdb';

describe('IGDB API access', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('authenticates and searches games using the IGDB API', async () => {
    const games = [{ id: 1, name: 'Hades II' }];
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ access_token: 'access-token', expires_in: 3600 }),
      )
      .mockResolvedValueOnce(Response.json(games));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      searchIgdbGames(
        { clientId: 'client-id', clientSecret: 'client-secret' },
        'Hades "II"',
        5,
      ),
    ).resolves.toEqual(games);

    const [tokenUrl, tokenRequest] = fetchMock.mock.calls[0] as [
      RequestInfo | URL,
      RequestInit,
    ];
    expect(tokenUrl).toBe('https://id.twitch.tv/oauth2/token');
    expect(tokenRequest.body).toBeInstanceOf(URLSearchParams);
    expect(tokenRequest.body?.toString()).toContain('client_id=client-id');
    expect(tokenRequest.body?.toString()).toContain(
      'client_secret=client-secret',
    );
    expect(fetchMock.mock.calls).toHaveLength(2);
    const [gameUrl, gameRequest] = fetchMock.mock.calls[1] as [
      RequestInfo | URL,
      RequestInit,
    ];
    expect(gameUrl).toBe('https://api.igdb.com/v4/games');
    expect(gameRequest?.headers).toMatchObject({
      'Client-ID': 'client-id',
      Authorization: 'Bearer access-token',
    });
    expect(gameRequest?.body).toContain(String.raw`search "Hades \"II\"";`);
    expect(gameRequest?.body).toContain('limit 5;');
  });
});

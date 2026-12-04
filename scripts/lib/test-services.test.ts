import { beforeEach, describe, expect, it, vi } from 'vitest';

type FakeStartedNetwork = {
  getName(): string;
  stop(): Promise<void>;
};

type FakeStartedPostgres = {
  getConnectionUri(): string;
  getUsername(): string;
  getPassword(): string;
  stop(): Promise<void>;
};

type FakeStartedS3 = {
  getHost(): string;
  getMappedPort(port: number): number;
  stop(): Promise<void>;
};

const mocks = vi.hoisted(() => ({
  startNetwork: vi.fn<() => Promise<FakeStartedNetwork>>(),
  startPostgres: vi.fn<(onNetwork: boolean) => Promise<FakeStartedPostgres>>(),
  startS3: vi.fn<(onNetwork: boolean) => Promise<FakeStartedS3>>(),
  run: vi.fn<() => Promise<number>>(),
  adminUnsafe: vi.fn<() => Promise<void>>(),
  adminEnd: vi.fn<() => Promise<void>>(),
}));

vi.mock('@testcontainers/postgresql', () => ({
  PostgreSqlContainer: class {
    #onNetwork = false;
    withDatabase() {
      return this;
    }
    withNetwork() {
      this.#onNetwork = true;
      return this;
    }
    withNetworkAliases() {
      return this;
    }
    start() {
      return mocks.startPostgres(this.#onNetwork);
    }
  },
}));

vi.mock('testcontainers', () => ({
  GenericContainer: class {
    #onNetwork = false;
    withExposedPorts() {
      return this;
    }
    withEnvironment() {
      return this;
    }
    withWaitStrategy() {
      return this;
    }
    withNetwork() {
      this.#onNetwork = true;
      return this;
    }
    withNetworkAliases() {
      return this;
    }
    start() {
      return mocks.startS3(this.#onNetwork);
    }
  },
  Network: class {
    start() {
      return mocks.startNetwork();
    }
  },
  Wait: {
    forHttp: () => ({
      forStatusCode: () => ({}),
    }),
  },
}));

vi.mock('postgres', () => ({
  default: () => ({
    unsafe: mocks.adminUnsafe,
    end: mocks.adminEnd,
  }),
}));

vi.mock('./node-tools.ts', () => ({
  run: mocks.run,
}));

import { startTestServices } from './test-services.ts';

const nextTick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Sets up fake PostgreSQL, S3Mock and Docker network handles whose `network.stop()` rejects
 * whenever a started container is still attached, matching Docker's active-endpoint check.
 */
function createFakeCluster() {
  const events: string[] = [];
  const attached = new Set<string>();

  const network: FakeStartedNetwork & { stop: ReturnType<typeof vi.fn<() => Promise<void>>> } = {
    getName: () => 'vexto-test-network',
    stop: vi.fn(async () => {
      events.push('network.stop');
      if (attached.size > 0) {
        throw new Error(
          `network vexto-test-network has active endpoints: ${[...attached].join(', ')}`,
        );
      }
    }),
  };

  const postgresContainer: FakeStartedPostgres & {
    stop: ReturnType<typeof vi.fn<() => Promise<void>>>;
  } = {
    getConnectionUri: () => 'postgres://test:secret@127.0.0.1:54321/vexto',
    getUsername: () => 'test',
    getPassword: () => 'secret',
    stop: vi.fn(async () => {
      events.push('postgres.stop');
      attached.delete('postgres');
    }),
  };

  const s3Container: FakeStartedS3 & {
    stop: ReturnType<typeof vi.fn<() => Promise<void>>>;
  } = {
    getHost: () => '127.0.0.1',
    getMappedPort: () => 59090,
    stop: vi.fn(async () => {
      events.push('s3.stop');
      attached.delete('s3');
    }),
  };

  mocks.startNetwork.mockResolvedValue(network);
  mocks.startPostgres.mockImplementation(async (onNetwork) => {
    if (onNetwork) attached.add('postgres');
    return postgresContainer;
  });
  mocks.startS3.mockImplementation(async (onNetwork) => {
    if (onNetwork) attached.add('s3');
    return s3Container;
  });
  mocks.run.mockResolvedValue(0);
  mocks.adminUnsafe.mockResolvedValue(undefined);
  mocks.adminEnd.mockResolvedValue(undefined);

  return { events, attached, network, postgresContainer, s3Container };
}

describe('startTestServices', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('stops PostgreSQL before the network and rethrows the S3Mock error when S3Mock fails on a network', async () => {
    const { events, network, postgresContainer } = createFakeCluster();
    const s3Error = new Error('S3Mock failed to start');
    mocks.startS3.mockRejectedValue(s3Error);

    await expect(startTestServices({ onNetwork: true })).rejects.toBe(s3Error);

    expect(postgresContainer.stop).toHaveBeenCalledTimes(1);
    expect(network.stop).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['postgres.stop', 'network.stop']);
  });

  it('waits for S3Mock to settle, stops it before the network, and rethrows the PostgreSQL error', async () => {
    const { events, attached, network, s3Container } = createFakeCluster();
    const postgresError = new Error('PostgreSQL failed to start');
    mocks.startPostgres.mockRejectedValue(postgresError);

    let markS3Started!: () => void;
    const s3Started = new Promise<void>((resolve) => {
      markS3Started = resolve;
    });
    mocks.startS3.mockImplementation(async (onNetwork) => {
      await nextTick();
      if (onNetwork) attached.add('s3');
      markS3Started();
      return s3Container;
    });

    await expect(startTestServices({ onNetwork: true })).rejects.toBe(postgresError);
    await s3Started;

    expect(s3Container.stop).toHaveBeenCalledTimes(1);
    expect(network.stop).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['s3.stop', 'network.stop']);
  });

  it('attempts stopping all containers before the network and preserves the migration error when cleanup throws', async () => {
    const { events, attached, network, postgresContainer, s3Container } = createFakeCluster();
    mocks.run.mockResolvedValue(1);
    postgresContainer.stop.mockImplementation(async () => {
      events.push('postgres.stop');
      attached.delete('postgres');
      throw new Error('postgres stop failed');
    });
    s3Container.stop.mockImplementation(async () => {
      await nextTick();
      events.push('s3.stop');
      attached.delete('s3');
    });
    network.stop.mockImplementation(async () => {
      events.push('network.stop');
      throw new Error('network stop failed');
    });

    await expect(startTestServices({ onNetwork: true })).rejects.toThrow(
      'Migrating the test database failed (exit code 1).',
    );

    expect(postgresContainer.stop).toHaveBeenCalledTimes(1);
    expect(s3Container.stop).toHaveBeenCalledTimes(1);
    expect(network.stop).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['postgres.stop', 's3.stop', 'network.stop']);
  });

  it('preserves the container startup error even when stopping the started container and network both throw', async () => {
    const { events, network, postgresContainer } = createFakeCluster();
    const s3Error = new Error('S3Mock failed to start');
    mocks.startS3.mockRejectedValue(s3Error);
    postgresContainer.stop.mockImplementation(async () => {
      events.push('postgres.stop');
      throw new Error('postgres stop failed');
    });
    network.stop.mockImplementation(async () => {
      events.push('network.stop');
      throw new Error('network stop failed');
    });

    await expect(startTestServices({ onNetwork: true })).rejects.toBe(s3Error);

    expect(postgresContainer.stop).toHaveBeenCalledTimes(1);
    expect(network.stop).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['postgres.stop', 'network.stop']);
  });

  it('stops the started container and rethrows the startup error when onNetwork is false', async () => {
    const { events, network, postgresContainer } = createFakeCluster();
    const s3Error = new Error('S3Mock failed to start');
    mocks.startS3.mockRejectedValue(s3Error);

    await expect(startTestServices()).rejects.toBe(s3Error);

    expect(postgresContainer.stop).toHaveBeenCalledTimes(1);
    expect(network.stop).not.toHaveBeenCalled();
    expect(events).toEqual(['postgres.stop']);
  });

  it('stops both containers before the network on normal teardown', async () => {
    const { events, network, postgresContainer, s3Container } = createFakeCluster();

    const services = await startTestServices({ onNetwork: true });
    expect(services.network).toBe('vexto-test-network');
    expect(services.env.DATABASE_URL).toBe('postgres://test:secret@127.0.0.1:54321/vexto');
    expect(services.env.S3_ENDPOINT).toBe('http://127.0.0.1:59090');

    await services.stop();

    expect(postgresContainer.stop).toHaveBeenCalledTimes(1);
    expect(s3Container.stop).toHaveBeenCalledTimes(1);
    expect(network.stop).toHaveBeenCalledTimes(1);
    expect(events.slice(0, 2).toSorted()).toEqual(['postgres.stop', 's3.stop']);
    expect(events.at(-1)).toBe('network.stop');
  });

  it('still stops the remaining container and network when one container stop rejects during teardown', async () => {
    const { events, attached, network, postgresContainer, s3Container } = createFakeCluster();
    const postgresStopError = new Error('postgres stop failed');
    postgresContainer.stop.mockImplementation(async () => {
      events.push('postgres.stop');
      attached.delete('postgres');
      throw postgresStopError;
    });
    s3Container.stop.mockImplementation(async () => {
      await nextTick();
      events.push('s3.stop');
      attached.delete('s3');
    });

    const services = await startTestServices({ onNetwork: true });

    await expect(services.stop()).rejects.toBe(postgresStopError);

    expect(postgresContainer.stop).toHaveBeenCalledTimes(1);
    expect(s3Container.stop).toHaveBeenCalledTimes(1);
    expect(network.stop).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['postgres.stop', 's3.stop', 'network.stop']);
  });

  it('rejects with the network teardown error when stopping the network fails directly', async () => {
    const { events, network } = createFakeCluster();
    const networkStopError = new Error('network stop failed');
    network.stop.mockImplementation(async () => {
      events.push('network.stop');
      throw networkStopError;
    });

    const services = await startTestServices({ onNetwork: true });

    await expect(services.stop()).rejects.toBe(networkStopError);
    expect(events.at(-1)).toBe('network.stop');
  });
});

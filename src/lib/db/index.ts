import { promises as fs } from 'fs';
import path from 'path';

const DB_DIR = path.join(process.cwd(), '.omega');

type Record_ = Record<string, any>;

async function ensureDir() {
  try {
    await fs.mkdir(DB_DIR, { recursive: true });
  } catch {
    // directory may already exist
  }
}

async function readJson(file: string): Promise<Record_[]> {
  await ensureDir();
  try {
    const raw = await fs.readFile(path.join(DB_DIR, file), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeJson(file: string, data: Record_[]): Promise<void> {
  await ensureDir();
  await fs.writeFile(path.join(DB_DIR, file), JSON.stringify(data, null, 2), 'utf8');
}

interface PrismaClient {
  omegaRun: {
    findUnique: (args: { where: { omegaRunId: string } }) => Promise<Record_ | null>;
    findMany: (args: { where?: Record_; include?: Record_; orderBy?: Record_ }) => Promise<Record_[]>;
    update: (args: { where: { id: number }; data: Record_ }) => Promise<Record_>;
  };
  approvalDecision: {
    create: (args: { data: Record_ }) => Promise<Record_>;
    findMany: (args: { where?: Record_; orderBy?: Record_; take?: number }) => Promise<Record_[]>;
  };
  pullRequest: {
    findUnique: (args: { where: { prNumber: number }; include?: Record_ }) => Promise<Record_ | null>;
    update: (args: { where: { id: number }; data: Record_ }) => Promise<Record_>;
  };
  githubCheckRun: {
    upsertMany: (args: { where: Record_; data: Record_[] }) => Promise<{ count: number }>;
    findMany: (args: { where: Record_; orderBy?: Record_ }) => Promise<Record_[]>;
  };
  prCheckRefresh: {
    findUnique: (args: { where: { prNumber: number } }) => Promise<Record_ | null>;
    upsert: (args: { where: { prNumber: number }; update: Record_; create: Record_ }) => Promise<Record_>;
  };
}

const prisma: PrismaClient = {
  omegaRun: {
    async findUnique({ where }) {
      const runs = await readJson('workflow-runs.json');
      return runs.find((r) => r.omegaRunId === where.omegaRunId) || null;
    },
    async findMany({ where, include, orderBy }) {
      let runs = await readJson('workflow-runs.json');
      if (where) {
        runs = runs.filter((r) => {
          for (const [key, val] of Object.entries(where)) {
            if (r[key] !== val) return false;
          }
          return true;
        });
      }
      if (orderBy) {
        const [key, dir] = Object.entries(orderBy)[0];
        runs.sort((a, b) => {
          const av = new Date(a[key] as any).getTime();
          const bv = new Date(b[key] as any).getTime();
          return dir === 'desc' ? bv - av : av - bv;
        });
      }
      return runs;
    },
    async update({ where, data }) {
      const runs = await readJson('workflow-runs.json');
      const idx = runs.findIndex((r) => r.id === where.id);
      if (idx === -1) throw new Error('Run not found');
      runs[idx] = { ...runs[idx], ...(data as Record_), updatedAt: new Date().toISOString() };
      await writeJson('workflow-runs.json', runs);
      return runs[idx];
    },
  },
  approvalDecision: {
    async create({ data }) {
      const decisions = await readJson('approval-decisions.json');
      const id = decisions.length > 0 ? Math.max(...decisions.map((d) => d.id)) + 1 : 1;
      const decision = { ...(data as Record_), id, decidedAt: new Date().toISOString() };
      decisions.push(decision);
      await writeJson('approval-decisions.json', decisions);
      return decision;
    },
    async findMany({ where, orderBy, take }) {
      let decisions = await readJson('approval-decisions.json');
      if (where) {
        decisions = decisions.filter((d) => {
          for (const [key, val] of Object.entries(where)) {
            if (d[key] !== val) return false;
          }
          return true;
        });
      }
      if (orderBy) {
        const [key, dir] = Object.entries(orderBy)[0];
        decisions.sort((a, b) => {
          const av = new Date(a[key] as any).getTime();
          const bv = new Date(b[key] as any).getTime();
          return dir === 'desc' ? bv - av : av - bv;
        });
      }
      if (take) decisions = decisions.slice(0, take);
      return decisions;
    },
  },
  pullRequest: {
    async findUnique({ where, include }) {
      const prs = await readJson('pull-requests.json');
      return prs.find((p) => p.prNumber === where.prNumber) || null;
    },
    async update({ where, data }) {
      const prs = await readJson('pull-requests.json');
      const idx = prs.findIndex((p) => p.id === where.id);
      if (idx === -1) throw new Error('PR not found');
      prs[idx] = { ...prs[idx], ...(data as Record_), updatedAt: new Date().toISOString() };
      await writeJson('pull-requests.json', prs);
      return prs[idx];
    },
  },
  githubCheckRun: {
    async upsertMany({ where, data }) {
      const checks = await readJson('check-runs.json');
      for (const check of data) {
        const idx = checks.findIndex(
          (c) => c.prNumber === where.prNumber && c.headSha === where.headSha && c.githubCheckId === (check as Record_).githubCheckId
        );
        if (idx === -1) {
          checks.push(check as Record_);
        } else {
          checks[idx] = { ...checks[idx], ...(check as Record_) };
        }
      }
      await writeJson('check-runs.json', checks);
      return { count: data.length };
    },
    async findMany({ where, orderBy }) {
      let checks = await readJson('check-runs.json');
      if (where) {
        checks = checks.filter((c) => {
          for (const [key, val] of Object.entries(where)) {
            if (c[key] !== val) return false;
          }
          return true;
        });
      }
      if (orderBy) {
        const [key, dir] = Object.entries(orderBy)[0];
        checks.sort((a, b) => {
          const av = a[key] || '';
          const bv = b[key] || '';
          return dir === 'asc' ? String(av).localeCompare(String(bv)) : String(bv).localeCompare(String(av));
        });
      }
      return checks;
    },
  },
  prCheckRefresh: {
    async findUnique({ where }) {
      const refreshes = await readJson('pr-check-refresh.json');
      return refreshes.find((r) => r.prNumber === where.prNumber) || null;
    },
    async upsert({ where, update, create }) {
      const refreshes = await readJson('pr-check-refresh.json');
      const idx = refreshes.findIndex((r) => r.prNumber === where.prNumber);
      if (idx === -1) {
        const entry = { ...(create as Record_), prNumber: where.prNumber };
        refreshes.push(entry);
        await writeJson('pr-check-refresh.json', refreshes);
        return entry;
      }
      refreshes[idx] = { ...refreshes[idx], ...(update as Record_) };
      await writeJson('pr-check-refresh.json', refreshes);
      return refreshes[idx];
    },
  },
};

export { prisma };

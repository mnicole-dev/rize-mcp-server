#!/usr/bin/env node

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const API_URL = 'https://api.rize.io/api/v1/graphql';

function getApiKey(): string {
  const key = process.env['RIZE_API_KEY'];
  if (!key) throw new Error('RIZE_API_KEY environment variable is required');
  return key;
}

async function gql(query: string, variables?: Record<string, unknown>): Promise<unknown> {
  const resp = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getApiKey()}`,
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = (await resp.json()) as { data?: unknown; errors?: Array<{ message: string }> };
  if (json.errors?.length) {
    throw new Error(json.errors.map((e) => e.message).join('; '));
  }
  return json.data;
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h === 0) return `${m}m`;
  return m > 0 ? `${h}h${m}m` : `${h}h`;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// ── Server ─────────────────────────────────────────────────

const server = new McpServer({
  name: 'rize-mcp-server',
  version: '1.0.0',
});

// ── User ───────────────────────────────────────────────────

server.tool('get-me', 'Get the currently authenticated Rize user.', {}, async () => {
  const data = (await gql('{ currentUser { email name } }')) as {
    currentUser: { email: string; name: string };
  };
  const u = data.currentUser;
  return textResult(`**${u.name}**\nEmail: ${u.email}`);
});

// ── Summaries ──────────────────────────────────────────────

server.tool(
  'get-summaries',
  'Get time tracking summaries (focus, break, meeting, tracked time) for a date range.',
  {
    startDate: z.string().default('').describe('Start date (YYYY-MM-DD). Defaults to today.'),
    endDate: z.string().default('').describe('End date (YYYY-MM-DD). Defaults to today.'),
    bucketSize: z
      .enum(['day', 'week', 'month'])
      .default('day')
      .describe('Bucket size for breakdown'),
    includeCategories: z.boolean().default(false).describe('Include category breakdown'),
  },
  async (params) => {
    const start = params.startDate || today();
    const end = params.endDate || today();
    const data = (await gql(
      `query($start: ISO8601Date!, $end: ISO8601Date!, $bucket: String!, $cats: Boolean) {
        summaries(startDate: $start, endDate: $end, bucketSize: $bucket, includeCategories: $cats) {
          startTime endTime bucketSize
          trackedTime trackedTimeAverage
          focusTime focusTimeAverage
          breakTime breakTimeAverage
          meetingTime meetingTimeAverage
          workHours workHoursAverage workHoursTarget
          buckets { date wday trackedTime focusTime breakTime meetingTime workHours pto }
          categories { category { name key work focus } timeSpent }
        }
      }`,
      { start, end, bucket: params.bucketSize, cats: params.includeCategories },
    )) as {
      summaries: {
        trackedTime: number;
        focusTime: number;
        breakTime: number;
        meetingTime: number;
        workHours: number;
        workHoursTarget: number;
        buckets: Array<{
          date: string;
          wday: string;
          trackedTime: number;
          focusTime: number;
          breakTime: number;
          meetingTime: number;
          workHours: number;
          pto: boolean;
        }>;
        categories?: Array<{ category: { name: string }; timeSpent: number }>;
      };
    };
    const s = data.summaries;
    const lines = [
      `**Summary ${start} → ${end}**`,
      `Tracked: ${formatDuration(s.trackedTime)} | Focus: ${formatDuration(s.focusTime)} | Break: ${formatDuration(s.breakTime)} | Meeting: ${formatDuration(s.meetingTime)}`,
      `Work hours: ${formatDuration(s.workHours)} / ${formatDuration(s.workHoursTarget)} target`,
    ];
    if (s.buckets.length > 0 && s.buckets.length <= 31) {
      lines.push('', '**Daily breakdown:**');
      for (const b of s.buckets) {
        const pto = b.pto ? ' [PTO]' : '';
        lines.push(
          `- ${b.date} (${b.wday}): tracked ${formatDuration(b.trackedTime)}, focus ${formatDuration(b.focusTime)}, work ${formatDuration(b.workHours)}${pto}`,
        );
      }
    }
    if (s.categories?.length) {
      lines.push('', '**Categories:**');
      for (const c of s.categories.sort((a, b) => b.timeSpent - a.timeSpent).slice(0, 15)) {
        lines.push(`- ${c.category.name}: ${formatDuration(c.timeSpent)}`);
      }
    }
    return textResult(lines.join('\n'));
  },
);

// ── Apps & Websites ────────────────────────────────────────

server.tool(
  'get-apps-and-websites',
  'Get apps and websites usage for a time range, showing where time was spent.',
  {
    startTime: z.string().describe('Start datetime (ISO 8601)'),
    endTime: z.string().describe('End datetime (ISO 8601)'),
  },
  async ({ startTime, endTime }) => {
    const data = (await gql(
      `query($start: ISO8601DateTime, $end: ISO8601DateTime) {
        appsAndWebsites(startTime: $start, endTime: $end) {
          appName title url urlHost type timeSpent
          timeCategory { name key work focus }
        }
      }`,
      { start: startTime, end: endTime },
    )) as {
      appsAndWebsites: Array<{
        appName: string;
        title: string;
        urlHost: string;
        type: string;
        timeSpent: number;
        timeCategory: { name: string; work: boolean; focus: boolean } | null;
      }>;
    };
    const apps = data.appsAndWebsites
      .sort((a, b) => b.timeSpent - a.timeSpent)
      .slice(0, 30);
    if (apps.length === 0) return textResult('No app/website activity found.');
    const lines = apps.map((a) => {
      const cat = a.timeCategory ? ` [${a.timeCategory.name}]` : '';
      const host = a.urlHost ? ` (${a.urlHost})` : '';
      return `- **${a.appName || a.title}**${host}: ${formatDuration(a.timeSpent)}${cat}`;
    });
    return textResult(lines.join('\n'));
  },
);

// ── Categories ─────────────────────────────────────────────

server.tool(
  'get-categories',
  'Get time spent by category for a time range.',
  {
    startTime: z.string().describe('Start datetime (ISO 8601)'),
    endTime: z.string().describe('End datetime (ISO 8601)'),
  },
  async ({ startTime, endTime }) => {
    const data = (await gql(
      `query($start: ISO8601DateTime, $end: ISO8601DateTime) {
        categories(startTime: $start, endTime: $end) {
          category { name key work focus idle } timeSpent
        }
      }`,
      { start: startTime, end: endTime },
    )) as {
      categories: Array<{
        category: { name: string; work: boolean; focus: boolean; idle: boolean };
        timeSpent: number;
      }>;
    };
    const cats = data.categories.sort((a, b) => b.timeSpent - a.timeSpent);
    if (cats.length === 0) return textResult('No category data found.');
    const lines = cats.map((c) => {
      const tags = [
        c.category.work ? 'work' : '',
        c.category.focus ? 'focus' : '',
        c.category.idle ? 'idle' : '',
      ]
        .filter(Boolean)
        .join(', ');
      return `- **${c.category.name}**: ${formatDuration(c.timeSpent)}${tags ? ` (${tags})` : ''}`;
    });
    return textResult(lines.join('\n'));
  },
);

// ── Sessions ───────────────────────────────────────────────

server.tool(
  'list-sessions',
  'List focus/break/meeting sessions for a time range.',
  {
    startTime: z.string().optional().describe('Start datetime (ISO 8601)'),
    endTime: z.string().optional().describe('End datetime (ISO 8601)'),
    sort: z.enum(['created_at', 'updated_at', 'start_time']).default('start_time').describe('Sort order'),
  },
  async (params) => {
    const data = (await gql(
      `query($start: ISO8601DateTime, $end: ISO8601DateTime, $sort: TimeEntrySortEnum) {
        sessions(startTime: $start, endTime: $end, sort: $sort) {
          id title description type source startTime endTime
        }
      }`,
      { start: params.startTime, end: params.endTime, sort: params.sort },
    )) as {
      sessions: Array<{
        id: string;
        title: string | null;
        description: string | null;
        type: string;
        startTime: string;
        endTime: string | null;
      }>;
    };
    if (data.sessions.length === 0) return textResult('No sessions found.');
    const lines = data.sessions.map((s) => {
      const title = s.title ? ` — ${s.title}` : '';
      const desc = s.description ? ` (${s.description})` : '';
      const end = s.endTime ? s.endTime.slice(11, 16) : 'running';
      return `- **[${s.type}]** ${s.startTime.slice(0, 10)} ${s.startTime.slice(11, 16)}→${end}${title}${desc} (id: ${s.id})`;
    });
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'get-current-session',
  'Get the currently active session (focus, break, or meeting).',
  {},
  async () => {
    const data = (await gql(
      `{ currentSession { id title description type source startTime endTime } }`,
    )) as {
      currentSession: {
        id: string;
        title: string | null;
        description: string | null;
        type: string;
        startTime: string;
        endTime: string | null;
      } | null;
    };
    if (!data.currentSession) return textResult('No active session.');
    const s = data.currentSession;
    const title = s.title ? `\nTitle: ${s.title}` : '';
    const desc = s.description ? `\nDescription: ${s.description}` : '';
    return textResult(
      `**Active session: ${s.type}**\nStarted: ${s.startTime}${title}${desc}\nID: ${s.id}`,
    );
  },
);

server.tool(
  'start-session-timer',
  'Start a new focus, break, or meeting session timer.',
  {
    type: z.enum(['focus', 'break', 'meeting', 'custom', 'other']).describe('Session type'),
    length: z.number().optional().describe('Duration in minutes'),
    title: z.string().optional().describe('Session title'),
    intention: z.string().optional().describe('What you intend to work on'),
  },
  async (params) => {
    const input: Record<string, unknown> = { type: params.type };
    if (params.length) input['length'] = params.length;
    if (params.title) input['title'] = params.title;
    if (params.intention) input['intention'] = params.intention;

    const data = (await gql(
      `mutation($input: StartSessionTimerInput!) {
        startSessionTimer(input: $input) { session { id type title startTime } errors }
      }`,
      { input },
    )) as { startSessionTimer: { session: { id: string; type: string; title: string | null; startTime: string }; errors: string[] | null } };
    const s = data.startSessionTimer.session;
    const title = s.title ? ` — ${s.title}` : '';
    return textResult(`Session started!\n- **${s.type}**${title}\n- Started: ${s.startTime}\n- ID: ${s.id}`);
  },
);

server.tool(
  'stop-session-timer',
  'Stop the currently running session timer.',
  {},
  async () => {
    const data = (await gql(
      `mutation($input: StopSessionTimerInput!) {
        stopSessionTimer(input: $input) { session { id type title startTime endTime } errors }
      }`,
      { input: {} },
    )) as { stopSessionTimer: { session: { id: string; type: string; title: string | null; startTime: string; endTime: string } } };
    const s = data.stopSessionTimer.session;
    return textResult(`Session stopped!\n- **${s.type}** ${s.startTime.slice(11, 16)}→${s.endTime.slice(11, 16)}\n- ID: ${s.id}`);
  },
);

server.tool(
  'extend-current-session',
  'Extend the current session timer by a number of minutes.',
  { length: z.number().describe('Minutes to extend by') },
  async ({ length }) => {
    const data = (await gql(
      `mutation($input: ExtendCurrentSessionInput!) {
        extendCurrentSession(input: $input) { session { id type endTime } errors }
      }`,
      { input: { length } },
    )) as { extendCurrentSession: { session: { id: string; type: string; endTime: string } } };
    const s = data.extendCurrentSession.session;
    return textResult(`Session extended!\n- **${s.type}** now ends at ${s.endTime.slice(11, 16)}\n- ID: ${s.id}`);
  },
);

server.tool(
  'create-session',
  'Create a manual session entry.',
  {
    type: z.enum(['focus', 'break', 'meeting', 'custom', 'other']).describe('Session type'),
    startTime: z.string().describe('Start datetime (ISO 8601)'),
    endTime: z.string().describe('End datetime (ISO 8601)'),
    title: z.string().optional().describe('Session title'),
    description: z.string().optional().describe('Session description'),
  },
  async (params) => {
    const args: Record<string, unknown> = {
      type: params.type,
      startTime: params.startTime,
      endTime: params.endTime,
    };
    if (params.title) args['title'] = params.title;
    if (params.description) args['description'] = params.description;

    const data = (await gql(
      `mutation($input: CreateSessionInput!) {
        createSession(input: $input) { session { id type title startTime endTime } errors }
      }`,
      { input: { args } },
    )) as { createSession: { session: { id: string; type: string; title: string | null; startTime: string; endTime: string } } };
    const s = data.createSession.session;
    return textResult(`Session created!\n- **${s.type}** ${s.startTime.slice(11, 16)}→${s.endTime.slice(11, 16)}\n- ID: ${s.id}`);
  },
);

server.tool(
  'update-session',
  'Update an existing session.',
  {
    id: z.string().describe('Session ID'),
    title: z.string().optional().describe('New title'),
    description: z.string().optional().describe('New description'),
    type: z.enum(['focus', 'break', 'meeting', 'custom', 'other']).optional().describe('New type'),
    startTime: z.string().optional().describe('New start time (ISO 8601)'),
    endTime: z.string().optional().describe('New end time (ISO 8601)'),
  },
  async (params) => {
    const args: Record<string, unknown> = { id: params.id };
    if (params.title !== undefined) args['title'] = params.title;
    if (params.description !== undefined) args['description'] = params.description;
    if (params.type) args['type'] = params.type;
    if (params.startTime) args['startTime'] = params.startTime;
    if (params.endTime) args['endTime'] = params.endTime;

    const data = (await gql(
      `mutation($input: UpdateSessionInput!) {
        updateSession(input: $input) { session { id type title } errors }
      }`,
      { input: { args } },
    )) as { updateSession: { session: { id: string; type: string; title: string | null } } };
    const s = data.updateSession.session;
    return textResult(`Session updated: **${s.type}**${s.title ? ` — ${s.title}` : ''} (id: ${s.id})`);
  },
);

server.tool(
  'delete-session',
  'Delete a session by ID.',
  { id: z.string().describe('Session ID') },
  async ({ id }) => {
    await gql(
      `mutation($input: DeleteSessionInput!) { deleteSession(input: $input) { session { id } errors } }`,
      { input: { id } },
    );
    return textResult(`Session ${id} deleted.`);
  },
);

// ── Projects ───────────────────────────────────────────────

server.tool(
  'list-projects',
  'List all projects.',
  {
    query: z.string().optional().describe('Search by name'),
    sort: z.enum(['created_at', 'updated_at', 'last_used_at']).optional().describe('Sort order'),
  },
  async (params) => {
    const vars: Record<string, unknown> = {};
    if (params.query) vars['query'] = params.query;
    if (params.sort) vars['sort'] = params.sort;

    const data = (await gql(
      `query($query: String, $sort: SortEnum) {
        projects(query: $query, sort: $sort, first: 100) {
          nodes { id name status color emoji totalTimeSpent timeBudget timeBudgetInterval client { name } }
        }
      }`,
      vars,
    )) as { projects: { nodes: Array<{ id: string; name: string; status: string; color: string; emoji: string; totalTimeSpent: number; timeBudget: number | null; client: { name: string } | null }> } };
    const projects = data.projects.nodes;
    if (projects.length === 0) return textResult('No projects found.');
    const lines = projects.map((p) => {
      const client = p.client ? ` — ${p.client.name}` : '';
      const budget = p.timeBudget ? ` / ${formatDuration(p.timeBudget)} budget` : '';
      const emoji = p.emoji ? `${p.emoji} ` : '';
      return `- ${emoji}**${p.name}**${client}: ${formatDuration(p.totalTimeSpent)}${budget} [${p.status}] (id: ${p.id})`;
    });
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'get-project',
  'Get a project by ID.',
  { id: z.string().describe('Project ID') },
  async ({ id }) => {
    const data = (await gql(
      `query($id: ID!) { project(id: $id) { id name status color emoji totalTimeSpent timeBudget timeBudgetInterval keywords client { name } } }`,
      { id },
    )) as { project: { id: string; name: string; status: string; totalTimeSpent: number; timeBudget: number | null; timeBudgetInterval: string | null; keywords: string[]; client: { name: string } | null } };
    const p = data.project;
    const client = p.client ? `\nClient: ${p.client.name}` : '';
    const budget = p.timeBudget ? `\nBudget: ${formatDuration(p.timeBudget)} per ${p.timeBudgetInterval}` : '';
    const kw = p.keywords?.length ? `\nKeywords: ${p.keywords.join(', ')}` : '';
    return textResult(`**${p.name}**\nStatus: ${p.status}\nTotal time: ${formatDuration(p.totalTimeSpent)}${budget}${client}${kw}\nID: ${p.id}`);
  },
);

server.tool(
  'create-project',
  'Create a new project.',
  {
    name: z.string().describe('Project name'),
    color: z.string().optional().describe('Color hex code'),
    emoji: z.string().optional().describe('Emoji'),
    keywords: z.array(z.string()).optional().describe('Keywords for auto-categorization'),
    timeBudget: z.number().optional().describe('Time budget in seconds'),
    timeBudgetInterval: z.string().optional().describe('Budget interval (e.g. "weekly")'),
    clientName: z.string().optional().describe('Client name to associate'),
  },
  async (params) => {
    const args: Record<string, unknown> = { name: params.name };
    if (params.color) args['color'] = params.color;
    if (params.emoji) args['emoji'] = params.emoji;
    if (params.keywords) args['keywords'] = params.keywords;
    if (params.timeBudget) args['timeBudget'] = params.timeBudget;
    if (params.timeBudgetInterval) args['timeBudgetInterval'] = params.timeBudgetInterval;
    if (params.clientName) args['clientName'] = params.clientName;

    const data = (await gql(
      `mutation($input: CreateProjectInput!) { createProject(input: $input) { project { id name } errors } }`,
      { input: { args } },
    )) as { createProject: { project: { id: string; name: string } } };
    return textResult(`Project created: **${data.createProject.project.name}** (id: ${data.createProject.project.id})`);
  },
);

server.tool(
  'update-project',
  'Update an existing project.',
  {
    id: z.string().describe('Project ID'),
    name: z.string().optional().describe('New name'),
    status: z.string().optional().describe('New status'),
    color: z.string().optional().describe('Color hex code'),
    emoji: z.string().optional().describe('Emoji'),
    keywords: z.array(z.string()).optional().describe('Keywords'),
    timeBudget: z.number().optional().describe('Time budget in seconds'),
    timeBudgetInterval: z.string().optional().describe('Budget interval'),
  },
  async (params) => {
    const args: Record<string, unknown> = { id: params.id };
    if (params.name) args['name'] = params.name;
    if (params.status) args['status'] = params.status;
    if (params.color) args['color'] = params.color;
    if (params.emoji) args['emoji'] = params.emoji;
    if (params.keywords) args['keywords'] = params.keywords;
    if (params.timeBudget !== undefined) args['timeBudget'] = params.timeBudget;
    if (params.timeBudgetInterval) args['timeBudgetInterval'] = params.timeBudgetInterval;

    const data = (await gql(
      `mutation($input: UpdateProjectInput!) { updateProject(input: $input) { project { id name } errors } }`,
      { input: { args } },
    )) as { updateProject: { project: { id: string; name: string } } };
    return textResult(`Project updated: **${data.updateProject.project.name}** (id: ${data.updateProject.project.id})`);
  },
);

server.tool(
  'delete-project',
  'Delete a project by ID.',
  { id: z.string().describe('Project ID') },
  async ({ id }) => {
    await gql(
      `mutation($input: DeleteProjectInput!) { deleteProject(input: $input) { project { id } errors } }`,
      { input: { id } },
    );
    return textResult(`Project ${id} deleted.`);
  },
);

// ── Tasks ──────────────────────────────────────────────────

server.tool(
  'list-tasks',
  'List all tasks.',
  {
    query: z.string().optional().describe('Search by name'),
    sort: z.enum(['created_at', 'updated_at', 'last_used_at']).optional().describe('Sort order'),
  },
  async (params) => {
    const vars: Record<string, unknown> = {};
    if (params.query) vars['query'] = params.query;
    if (params.sort) vars['sort'] = params.sort;

    const data = (await gql(
      `query($query: String, $sort: SortEnum) {
        tasks(query: $query, sort: $sort, first: 100) {
          nodes { id name status emoji totalTimeSpent project { name } assignee { name } }
        }
      }`,
      vars,
    )) as { tasks: { nodes: Array<{ id: string; name: string; status: string; emoji: string; totalTimeSpent: number; project: { name: string } | null; assignee: { name: string } | null }> } };
    const tasks = data.tasks.nodes;
    if (tasks.length === 0) return textResult('No tasks found.');
    const lines = tasks.map((t) => {
      const proj = t.project ? ` (${t.project.name})` : '';
      const emoji = t.emoji ? `${t.emoji} ` : '';
      return `- ${emoji}**${t.name}**${proj}: ${formatDuration(t.totalTimeSpent)} [${t.status}] (id: ${t.id})`;
    });
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'create-task',
  'Create a new task.',
  {
    name: z.string().describe('Task name'),
    projectName: z.string().optional().describe('Project name to associate'),
    assigneeEmail: z.string().optional().describe('Assignee email'),
    color: z.string().optional().describe('Color hex code'),
    emoji: z.string().optional().describe('Emoji'),
    keywords: z.array(z.string()).optional().describe('Keywords'),
    timeBudget: z.number().optional().describe('Time budget in seconds'),
    timeBudgetInterval: z.string().optional().describe('Budget interval'),
  },
  async (params) => {
    const args: Record<string, unknown> = { name: params.name };
    if (params.projectName) args['projectName'] = params.projectName;
    if (params.assigneeEmail) args['assigneeEmail'] = params.assigneeEmail;
    if (params.color) args['color'] = params.color;
    if (params.emoji) args['emoji'] = params.emoji;
    if (params.keywords) args['keywords'] = params.keywords;
    if (params.timeBudget) args['timeBudget'] = params.timeBudget;
    if (params.timeBudgetInterval) args['timeBudgetInterval'] = params.timeBudgetInterval;

    const data = (await gql(
      `mutation($input: CreateTaskInput!) { createTask(input: $input) { task { id name } errors } }`,
      { input: { args } },
    )) as { createTask: { task: { id: string; name: string } } };
    return textResult(`Task created: **${data.createTask.task.name}** (id: ${data.createTask.task.id})`);
  },
);

server.tool(
  'update-task',
  'Update an existing task.',
  {
    id: z.string().describe('Task ID'),
    name: z.string().optional().describe('New name'),
    status: z.string().optional().describe('New status'),
    color: z.string().optional().describe('Color hex code'),
    emoji: z.string().optional().describe('Emoji'),
    keywords: z.array(z.string()).optional().describe('Keywords'),
    projectName: z.string().optional().describe('Project name'),
    assigneeEmail: z.string().optional().describe('Assignee email'),
  },
  async (params) => {
    const args: Record<string, unknown> = { id: params.id };
    if (params.name) args['name'] = params.name;
    if (params.status) args['status'] = params.status;
    if (params.color) args['color'] = params.color;
    if (params.emoji) args['emoji'] = params.emoji;
    if (params.keywords) args['keywords'] = params.keywords;
    if (params.projectName) args['projectName'] = params.projectName;
    if (params.assigneeEmail) args['assigneeEmail'] = params.assigneeEmail;

    const data = (await gql(
      `mutation($input: UpdateTaskInput!) { updateTask(input: $input) { task { id name } errors } }`,
      { input: { args } },
    )) as { updateTask: { task: { id: string; name: string } } };
    return textResult(`Task updated: **${data.updateTask.task.name}** (id: ${data.updateTask.task.id})`);
  },
);

server.tool(
  'delete-task',
  'Delete a task by ID.',
  { id: z.string().describe('Task ID') },
  async ({ id }) => {
    await gql(
      `mutation($input: DeleteTaskInput!) { deleteTask(input: $input) { task { id } errors } }`,
      { input: { id } },
    );
    return textResult(`Task ${id} deleted.`);
  },
);

// ── Clients ────────────────────────────────────────────────

server.tool(
  'list-clients',
  'List all clients.',
  {
    query: z.string().optional().describe('Search by name'),
    sort: z.enum(['created_at', 'updated_at', 'last_used_at']).optional().describe('Sort order'),
  },
  async (params) => {
    const vars: Record<string, unknown> = {};
    if (params.query) vars['query'] = params.query;
    if (params.sort) vars['sort'] = params.sort;

    const data = (await gql(
      `query($query: String, $sort: SortEnum) {
        clients(query: $query, sort: $sort, first: 100) {
          nodes { id name status emoji hourlyRate totalTimeSpent }
        }
      }`,
      vars,
    )) as { clients: { nodes: Array<{ id: string; name: string; status: string; emoji: string; hourlyRate: number | null; totalTimeSpent: number }> } };
    const clients = data.clients.nodes;
    if (clients.length === 0) return textResult('No clients found.');
    const lines = clients.map((c) => {
      const rate = c.hourlyRate ? ` @ ${c.hourlyRate}/h` : '';
      const emoji = c.emoji ? `${c.emoji} ` : '';
      return `- ${emoji}**${c.name}**: ${formatDuration(c.totalTimeSpent)}${rate} [${c.status}] (id: ${c.id})`;
    });
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'create-client',
  'Create a new client.',
  {
    name: z.string().describe('Client name'),
    color: z.string().optional().describe('Color hex code'),
    emoji: z.string().optional().describe('Emoji'),
    hourlyRate: z.number().optional().describe('Hourly rate'),
    keywords: z.array(z.string()).optional().describe('Keywords'),
    timeBudget: z.number().optional().describe('Time budget in seconds'),
    timeBudgetInterval: z.string().optional().describe('Budget interval'),
  },
  async (params) => {
    const args: Record<string, unknown> = { name: params.name };
    if (params.color) args['color'] = params.color;
    if (params.emoji) args['emoji'] = params.emoji;
    if (params.hourlyRate !== undefined) args['hourlyRate'] = params.hourlyRate;
    if (params.keywords) args['keywords'] = params.keywords;
    if (params.timeBudget) args['timeBudget'] = params.timeBudget;
    if (params.timeBudgetInterval) args['timeBudgetInterval'] = params.timeBudgetInterval;

    const data = (await gql(
      `mutation($input: CreateClientInput!) { createClient(input: $input) { client { id name } errors } }`,
      { input: { args } },
    )) as { createClient: { client: { id: string; name: string } } };
    return textResult(`Client created: **${data.createClient.client.name}** (id: ${data.createClient.client.id})`);
  },
);

server.tool(
  'update-client',
  'Update an existing client.',
  {
    id: z.string().describe('Client ID'),
    name: z.string().optional().describe('New name'),
    status: z.string().optional().describe('New status'),
    color: z.string().optional().describe('Color hex code'),
    emoji: z.string().optional().describe('Emoji'),
    hourlyRate: z.number().optional().describe('Hourly rate'),
    keywords: z.array(z.string()).optional().describe('Keywords'),
  },
  async (params) => {
    const args: Record<string, unknown> = { id: params.id };
    if (params.name) args['name'] = params.name;
    if (params.status) args['status'] = params.status;
    if (params.color) args['color'] = params.color;
    if (params.emoji) args['emoji'] = params.emoji;
    if (params.hourlyRate !== undefined) args['hourlyRate'] = params.hourlyRate;
    if (params.keywords) args['keywords'] = params.keywords;

    const data = (await gql(
      `mutation($input: UpdateClientInput!) { updateClient(input: $input) { client { id name } errors } }`,
      { input: { args } },
    )) as { updateClient: { client: { id: string; name: string } } };
    return textResult(`Client updated: **${data.updateClient.client.name}** (id: ${data.updateClient.client.id})`);
  },
);

server.tool(
  'delete-client',
  'Delete a client by ID.',
  { id: z.string().describe('Client ID') },
  async ({ id }) => {
    await gql(
      `mutation($input: DeleteClientInput!) { deleteClient(input: $input) { client { id } errors } }`,
      { input: { id } },
    );
    return textResult(`Client ${id} deleted.`);
  },
);

// ── Time Entries (Project) ─────────────────────────────────

server.tool(
  'list-project-time-entries',
  'List time entries for projects.',
  {
    startTime: z.string().optional().describe('Start datetime (ISO 8601)'),
    endTime: z.string().optional().describe('End datetime (ISO 8601)'),
    sort: z.enum(['created_at', 'updated_at', 'start_time']).default('start_time').describe('Sort'),
  },
  async (params) => {
    const data = (await gql(
      `query($start: ISO8601DateTime, $end: ISO8601DateTime, $sort: TimeEntrySortEnum) {
        projectTimeEntries(startTime: $start, endTime: $end, sort: $sort) {
          id description duration startTime endTime source project { name }
        }
      }`,
      { start: params.startTime, end: params.endTime, sort: params.sort },
    )) as { projectTimeEntries: Array<{ id: string; description: string | null; duration: number; startTime: string; endTime: string; project: { name: string } }> };
    const entries = data.projectTimeEntries;
    if (entries.length === 0) return textResult('No project time entries found.');
    const lines = entries.map((e) => {
      const desc = e.description ? ` — ${e.description}` : '';
      return `- **${e.project.name}** ${e.startTime.slice(0, 10)}: ${formatDuration(e.duration)}${desc} (id: ${e.id})`;
    });
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'create-project-time-entry',
  'Create a time entry for a project.',
  {
    projectId: z.string().describe('Project ID'),
    startTime: z.string().describe('Start datetime (ISO 8601)'),
    endTime: z.string().describe('End datetime (ISO 8601)'),
    description: z.string().optional().describe('Description'),
    billable: z.boolean().optional().describe('Billable'),
  },
  async (params) => {
    const input: Record<string, unknown> = {
      projectId: params.projectId,
      startTime: params.startTime,
      endTime: params.endTime,
    };
    if (params.description) input['description'] = params.description;
    if (params.billable !== undefined) input['billable'] = params.billable;

    const data = (await gql(
      `mutation($input: CreateProjectTimeEntryInput!) {
        createProjectTimeEntry(input: $input) { timeEntry { id duration project { name } } errors }
      }`,
      { input },
    )) as { createProjectTimeEntry: { timeEntry: { id: string; duration: number; project: { name: string } } } };
    const e = data.createProjectTimeEntry.timeEntry;
    return textResult(`Time entry created: **${e.project.name}** ${formatDuration(e.duration)} (id: ${e.id})`);
  },
);

server.tool(
  'delete-project-time-entry',
  'Delete a project time entry.',
  { id: z.string().describe('Time entry ID') },
  async ({ id }) => {
    await gql(
      `mutation($input: DeleteProjectTimeEntryInput!) { deleteProjectTimeEntry(input: $input) { timeEntry { id } errors } }`,
      { input: { id } },
    );
    return textResult(`Project time entry ${id} deleted.`);
  },
);

// ── Time Entries (Task) ────────────────────────────────────

server.tool(
  'list-task-time-entries',
  'List time entries for tasks.',
  {
    startTime: z.string().optional().describe('Start datetime (ISO 8601)'),
    endTime: z.string().optional().describe('End datetime (ISO 8601)'),
    sort: z.enum(['created_at', 'updated_at', 'start_time']).default('start_time').describe('Sort'),
  },
  async (params) => {
    const data = (await gql(
      `query($start: ISO8601DateTime, $end: ISO8601DateTime, $sort: TimeEntrySortEnum) {
        taskTimeEntries(startTime: $start, endTime: $end, sort: $sort) {
          id description duration startTime endTime task { name }
        }
      }`,
      { start: params.startTime, end: params.endTime, sort: params.sort },
    )) as { taskTimeEntries: Array<{ id: string; description: string | null; duration: number; startTime: string; endTime: string; task: { name: string } }> };
    const entries = data.taskTimeEntries;
    if (entries.length === 0) return textResult('No task time entries found.');
    const lines = entries.map((e) => {
      const desc = e.description ? ` — ${e.description}` : '';
      return `- **${e.task.name}** ${e.startTime.slice(0, 10)}: ${formatDuration(e.duration)}${desc} (id: ${e.id})`;
    });
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'create-task-time-entry',
  'Create a time entry for a task.',
  {
    taskId: z.string().describe('Task ID'),
    startTime: z.string().describe('Start datetime (ISO 8601)'),
    endTime: z.string().describe('End datetime (ISO 8601)'),
    description: z.string().optional().describe('Description'),
    billable: z.boolean().optional().describe('Billable'),
  },
  async (params) => {
    const input: Record<string, unknown> = {
      taskId: params.taskId,
      startTime: params.startTime,
      endTime: params.endTime,
    };
    if (params.description) input['description'] = params.description;
    if (params.billable !== undefined) input['billable'] = params.billable;

    const data = (await gql(
      `mutation($input: CreateTaskTimeEntryInput!) {
        createTaskTimeEntry(input: $input) { timeEntry { id duration task { name } } errors }
      }`,
      { input },
    )) as { createTaskTimeEntry: { timeEntry: { id: string; duration: number; task: { name: string } } } };
    const e = data.createTaskTimeEntry.timeEntry;
    return textResult(`Time entry created: **${e.task.name}** ${formatDuration(e.duration)} (id: ${e.id})`);
  },
);

server.tool(
  'delete-task-time-entry',
  'Delete a task time entry.',
  { id: z.string().describe('Time entry ID') },
  async ({ id }) => {
    await gql(
      `mutation($input: DeleteTaskTimeEntryInput!) { deleteTaskTimeEntry(input: $input) { timeEntry { id } errors } }`,
      { input: { id } },
    );
    return textResult(`Task time entry ${id} deleted.`);
  },
);

// ── Time Entries (Client) ──────────────────────────────────

server.tool(
  'list-client-time-entries',
  'List time entries for clients.',
  {
    startTime: z.string().optional().describe('Start datetime (ISO 8601)'),
    endTime: z.string().optional().describe('End datetime (ISO 8601)'),
    sort: z.enum(['created_at', 'updated_at', 'start_time']).default('start_time').describe('Sort'),
  },
  async (params) => {
    const data = (await gql(
      `query($start: ISO8601DateTime, $end: ISO8601DateTime, $sort: TimeEntrySortEnum) {
        clientTimeEntries(startTime: $start, endTime: $end, sort: $sort) {
          id description duration startTime endTime client { name }
        }
      }`,
      { start: params.startTime, end: params.endTime, sort: params.sort },
    )) as { clientTimeEntries: Array<{ id: string; description: string | null; duration: number; startTime: string; endTime: string; client: { name: string } }> };
    const entries = data.clientTimeEntries;
    if (entries.length === 0) return textResult('No client time entries found.');
    const lines = entries.map((e) => {
      const desc = e.description ? ` — ${e.description}` : '';
      return `- **${e.client.name}** ${e.startTime.slice(0, 10)}: ${formatDuration(e.duration)}${desc} (id: ${e.id})`;
    });
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'create-client-time-entry',
  'Create a time entry for a client.',
  {
    clientId: z.string().describe('Client ID'),
    startTime: z.string().describe('Start datetime (ISO 8601)'),
    endTime: z.string().describe('End datetime (ISO 8601)'),
    description: z.string().optional().describe('Description'),
    billable: z.boolean().optional().describe('Billable'),
  },
  async (params) => {
    const input: Record<string, unknown> = {
      clientId: params.clientId,
      startTime: params.startTime,
      endTime: params.endTime,
    };
    if (params.description) input['description'] = params.description;
    if (params.billable !== undefined) input['billable'] = params.billable;

    const data = (await gql(
      `mutation($input: CreateClientTimeEntryInput!) {
        createClientTimeEntry(input: $input) { timeEntry { id duration client { name } } errors }
      }`,
      { input },
    )) as { createClientTimeEntry: { timeEntry: { id: string; duration: number; client: { name: string } } } };
    const e = data.createClientTimeEntry.timeEntry;
    return textResult(`Time entry created: **${e.client.name}** ${formatDuration(e.duration)} (id: ${e.id})`);
  },
);

server.tool(
  'delete-client-time-entry',
  'Delete a client time entry.',
  { id: z.string().describe('Time entry ID') },
  async ({ id }) => {
    await gql(
      `mutation($input: DeleteClientTimeEntryInput!) { deleteClientTimeEntry(input: $input) { timeEntry { id } errors } }`,
      { input: { id } },
    );
    return textResult(`Client time entry ${id} deleted.`);
  },
);

// ── Start ──────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

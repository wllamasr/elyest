/**
 * Run with: bun examples/basic.ts
 * Then: curl localhost:3000/notes   |   curl -H 'authorization: Bearer alice' localhost:3000/notes/mine
 */
import 'reflect-metadata';
import { z } from 'zod';
import {
  Authenticated,
  Authorize,
  Body,
  Controller,
  CurrentUser,
  Get,
  Injectable,
  Module,
  Post,
  Public,
  Serialize,
  createApp,
  evaluateRule,
} from '@elyest/core';
import { MemoryRateLimitStore, createRateLimiter } from '@elyest/core/security';

interface User {
  id: string;
  permissions: string[];
}

@Injectable()
class NotesService {
  private readonly notes = [{ id: 1, owner: 'alice', text: 'hello', internal: 'never sent' }];

  all() {
    return this.notes;
  }
  of(owner: string) {
    return this.notes.filter((note) => note.owner === owner);
  }
  add(owner: string, text: string) {
    const note = { id: this.notes.length + 1, owner, text, internal: 'never sent' };
    this.notes.push(note);
    return note;
  }
}

const Note = z.object({ id: z.number(), owner: z.string(), text: z.string() });

@Controller('/notes')
class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Get()
  @Public()
  @Serialize(Note)
  list() {
    return this.notes.all();
  }

  @Get('/mine')
  @Authenticated()
  @Serialize(Note)
  mine(@CurrentUser() user: User) {
    return this.notes.of(user.id);
  }

  @Post()
  @Authorize('notes:write')
  @Serialize(Note)
  create(@CurrentUser() user: User, @Body(z.object({ text: z.string().min(1).max(500) })) body: { text: string }) {
    return this.notes.add(user.id, body.text);
  }
}

@Module({ controllers: [NotesController], providers: [NotesService] })
class AppModule {}

const limiter = createRateLimiter({ store: new MemoryRateLimitStore(), keySalt: 'replace-with-a-random-secret' });

const app = await createApp({
  modules: [AppModule],
  // Demo only: a real app verifies a session cookie or a signed token here
  authenticate: (ctx): User | null => {
    const id = ctx.request.headers.get('authorization')?.replace(/^Bearer /, '');
    return id ? { id, permissions: id === 'alice' ? ['notes:write'] : [] } : null;
  },
  authorizer: (user: User, requirement) => evaluateRule(requirement as string, (permission) => user.permissions.includes(permission)),
  beforeHandle: [(ctx) => limiter.check(ctx)],
  cors: { origins: ['http://localhost:5173'] },
});

if (import.meta.main) {
  app.listen(3000);
  console.log('Listening on http://localhost:3000');
}

export { app };

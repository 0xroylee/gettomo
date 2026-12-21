import { Effect } from "effect";
import { HostEnv, ProjectNotes } from "./ports.ts";

/** The project of the current directory. Outside a Git checkout this fails: no fallback. */
export const currentProject = Effect.gen(function* () {
  const notes = yield* ProjectNotes;
  const env = yield* HostEnv;
  return yield* notes.project(env.cwd);
});

export const listNotes = Effect.gen(function* () {
  const notes = yield* ProjectNotes;
  const project = yield* currentProject;
  return { project, entries: yield* notes.list(project.id) };
});

export const showNote = (id: number) =>
  Effect.gen(function* () {
    const project = yield* currentProject;
    return { project, note: yield* (yield* ProjectNotes).get(project.id, id) };
  });

export const addNote = (text: string) =>
  Effect.gen(function* () {
    const project = yield* currentProject;
    const env = yield* HostEnv;
    return { project, note: yield* (yield* ProjectNotes).add(project.id, text, env.now()) };
  });

export const updateNote = (id: number, text: string) =>
  Effect.gen(function* () {
    const project = yield* currentProject;
    const env = yield* HostEnv;
    return { project, note: yield* (yield* ProjectNotes).update(project.id, id, text, env.now()) };
  });

export const removeNote = (id: number) =>
  Effect.gen(function* () {
    const project = yield* currentProject;
    yield* (yield* ProjectNotes).remove(project.id, id);
    return { project, removed: id };
  });

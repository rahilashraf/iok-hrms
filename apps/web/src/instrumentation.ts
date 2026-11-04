/**
 * Runs once when the web server starts. Refuses to start with missing or unsafe server
 * settings (production requires them to be explicit), instead of failing per request.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { serverConfigProblems } = await import('./lib/server/config');
  const problems = serverConfigProblems();
  if (problems.length > 0) {
    throw new Error(`Invalid web server configuration:\n- ${problems.join('\n- ')}`);
  }
}

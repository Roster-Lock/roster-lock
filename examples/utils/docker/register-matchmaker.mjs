// Registers a matchmaker with a relay's admin API, then exits. No
// dependencies, so it runs on a stock node image - the examples'
// docker-compose files run it as a one-shot `register-matchmaker` service once
// the relay and matchmaker are healthy, and start-services runs the same
// script locally (@roster-lock/example-utils' services.ts).
//
// Environment:
//   RELAY_SERVER_URL           the relay
//   INITIAL_ADMIN_USERNAME     the relay's admin login (the relay.env values)
//   INITIAL_ADMIN_PASSWORD
//   MATCHMAKER_NAME            what to register it as
//   MATCHMAKER_PUBLIC_KEY      its public key, or
//   MATCHMAKER_PUBLIC_KEY_URL  a URL answering { publicKey } (custom-quick's /public-key)
//
// matchmakers.name is UNIQUE in the relay's schema, so an existing
// registration under the same name and key is reused; the same name with a
// different key fails - restart the services so the relay starts fresh.

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function request(url, init, what) {
  const response = await fetch(url, init);
  const text = await response.text();
  if (!response.ok) throw new Error(`${what} failed (${response.status}): ${text}`);
  return JSON.parse(text);
}

async function main() {
  const relay = requireEnv("RELAY_SERVER_URL");
  const name = requireEnv("MATCHMAKER_NAME");
  const publicKey = process.env.MATCHMAKER_PUBLIC_KEY
    || (await request(requireEnv("MATCHMAKER_PUBLIC_KEY_URL"), {}, "Getting the matchmaker's public key")).publicKey;

  const { token } = await request(`${relay}/api/v1/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: requireEnv("INITIAL_ADMIN_USERNAME"), password: requireEnv("INITIAL_ADMIN_PASSWORD") }),
  }, "Logging into the relay's admin API");
  const auth = { Authorization: `Bearer ${token}` };

  const existing = (await request(`${relay}/api/v1/matchmaker`, { headers: auth }, "Listing matchmakers"))
    .find((matchmaker) => matchmaker.name === name);
  if (existing) {
    if (existing.public_key !== publicKey) {
      throw new Error(`"${name}" is already registered with a different public key - restart the services so the relay starts fresh`);
    }
    console.log(`"${name}" is already registered`);
    return;
  }
  await request(`${relay}/api/v1/matchmaker`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ name, publicKey }),
  }, "Registering the matchmaker");
  console.log(`Registered "${name}" with ${relay}`);
}

main().catch((error) => {
  console.error(error.message ?? error);
  process.exit(1);
});

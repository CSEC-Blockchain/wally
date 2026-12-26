-- Early access list, in the "wally" Neon project. Separate from the product schema in docs/DATA-MODEL.md.
CREATE TABLE signups (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254 AND email LIKE '%_@_%'),
  use_case text CHECK (length(use_case) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE removal_requests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254 AND email LIKE '%_@_%'),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The website connects as wally_site. Create it with a password of your own:
--   CREATE ROLE wally_site LOGIN PASSWORD '...' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
GRANT INSERT (email, use_case) ON signups TO wally_site;
GRANT INSERT (email) ON removal_requests TO wally_site;

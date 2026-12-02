import { sql, type Kysely } from 'kysely';

/** Group C foundation only. No imports, customer auth, provider tokens or consent inference. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE customers (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
      notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000),
      version integer NOT NULL DEFAULT 1 CHECK (version > 0),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(location_id,id)
    );
    CREATE INDEX customers_location_name_idx ON customers(location_id,lower(name));
    CREATE TABLE customer_contacts (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL,
      customer_id uuid NOT NULL,
      kind text NOT NULL CHECK (kind = 'PHONE'),
      value text NOT NULL CHECK (value ~ '^[+][1-9][0-9]{1,14}$'),
      label text NOT NULL DEFAULT '' CHECK (length(label) <= 60),
      is_primary boolean NOT NULL DEFAULT false,
      FOREIGN KEY(location_id,customer_id) REFERENCES customers(location_id,id),
      UNIQUE(customer_id,kind,value)
    );
    CREATE INDEX customer_phone_lookup_idx ON customer_contacts(location_id,value);
    CREATE UNIQUE INDEX customer_primary_phone_idx ON customer_contacts(customer_id) WHERE is_primary;
    CREATE TABLE customer_addresses (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL,
      customer_id uuid NOT NULL,
      label text NOT NULL DEFAULT '' CHECK (length(label) <= 60),
      line1 text NOT NULL CHECK (length(btrim(line1)) BETWEEN 1 AND 200),
      line2 text NOT NULL DEFAULT '' CHECK (length(line2) <= 200),
      city text NOT NULL CHECK (length(btrim(city)) BETWEEN 1 AND 100),
      region text NOT NULL CHECK (length(btrim(region)) BETWEEN 1 AND 100),
      postal_code text NOT NULL CHECK (length(btrim(postal_code)) BETWEEN 1 AND 20),
      country text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
      instructions text NOT NULL DEFAULT '' CHECK (length(instructions) <= 1000),
      is_primary boolean NOT NULL DEFAULT false,
      FOREIGN KEY(location_id,customer_id) REFERENCES customers(location_id,id)
    );
    CREATE INDEX customer_address_lookup_idx ON customer_addresses(location_id,customer_id);
    CREATE UNIQUE INDEX customer_primary_address_idx ON customer_addresses(customer_id) WHERE is_primary;
    CREATE TABLE customer_preferences (
      customer_id uuid PRIMARY KEY,
      location_id uuid NOT NULL,
      vip boolean NOT NULL DEFAULT false,
      no_delivery boolean NOT NULL DEFAULT false,
      FOREIGN KEY(location_id,customer_id) REFERENCES customers(location_id,id)
    );
  `.execute(db);
}

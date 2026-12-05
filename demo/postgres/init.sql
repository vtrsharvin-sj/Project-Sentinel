-- Runs once on first start of the postgres container (mounted into /docker-entrypoint-initdb.d).
CREATE TABLE IF NOT EXISTS orders (
    id         SERIAL PRIMARY KEY,
    item       TEXT        NOT NULL,
    quantity   INTEGER     NOT NULL DEFAULT 1 CHECK (quantity > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO orders (item, quantity) VALUES
    ('widget', 3), ('gadget', 1), ('gizmo', 5), ('doohickey', 2), ('sprocket', 10);

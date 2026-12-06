-- Template gallery. The `templates` table itself is in 0001_initial.sql.
-- Lookups by name (publish/override) and by category (gallery pages).
CREATE INDEX IF NOT EXISTS templates_name ON templates (name);
CREATE INDEX IF NOT EXISTS templates_category ON templates (category);

-- Built-in templates. Their sources live in worker/src/templates/seed.ts (same ids); the zip is
-- written to R2 on first use. Deleting one in the gallery removes it for good.
INSERT OR IGNORE INTO templates (id, name, category, description, description_md, author, author_md, license, main_file, compiler, language, version, owner_id, last_updated) VALUES
  ('5eed00000000000000000001', 'Journal Article', '/templates/academic-journal',
   '<p>A one-column article: title block, abstract, theorems, an equation, a booktabs table, a TikZ figure and a natbib bibliography.</p>',
   'A one-column article: title block, abstract, theorems, an equation, a booktabs table, a TikZ figure and a natbib bibliography.',
   'Cloudleaf', 'Cloudleaf', 'cc_by_4.0', 'main.tex', 'pdflatex', 'en', 1, NULL, 1764806400000),
  ('5eed00000000000000000002', 'Technical Report', '/templates/report',
   '<p>A report with a title page, front matter (abstract, contents, lists of figures and tables), chapters in separate files, an appendix and a bibliography.</p>',
   'A report with a title page, front matter (abstract, contents, lists of figures and tables), chapters in separate files, an appendix and a bibliography.',
   'Cloudleaf', 'Cloudleaf', 'cc_by_4.0', 'main.tex', 'pdflatex', 'en', 1, NULL, 1764806400000),
  ('5eed00000000000000000003', 'Beamer Presentation', '/templates/presentation',
   '<p>A 16:9 Beamer talk (Madrid theme) with section outlines, overlays, columns, blocks, a TikZ diagram and a results table.</p>',
   'A 16:9 Beamer talk (Madrid theme) with section outlines, overlays, columns, blocks, a TikZ diagram and a results table.',
   'Cloudleaf', 'Cloudleaf', 'cc_by_4.0', 'main.tex', 'pdflatex', 'en', 1, NULL, 1764806400000);

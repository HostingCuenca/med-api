-- =====================================================================
-- 006_entrenador.sql
-- Entrenador CACES: cimientos.
--  1. Dificultad empírica y distractor más elegido por pregunta (desde el historial legacy)
--  2. Repetición espaciada (SM-2) y confianza en el progreso por pregunta
--  3. Vínculo especialidad ↔ clases / materiales (emparejado automático por título)
--  4. Nuevos orígenes de sesión (hoy, diagnostico, entrenar_area, examen_real)
-- NO modifica tablas legacy. Idempotente. Requiere 001..003.
-- Aplicar:  node migrations/run.js 006_entrenador.sql
-- =====================================================================
BEGIN;

-- ---------------------------------------------------------------------
-- 1. Dificultad empírica y distractor frecuente
-- ---------------------------------------------------------------------
ALTER TABLE sim_preguntas
    ADD COLUMN IF NOT EXISTS respuestas_hist  int,
    ADD COLUMN IF NOT EXISTS acierto_hist     numeric(5,2),
    ADD COLUMN IF NOT EXISTS distractor_id    uuid REFERENCES sim_opciones(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS distractor_pct   numeric(5,2);

-- Historial legacy por pregunta del banco (todas las legacy duplicadas apuntan a la misma canónica)
CREATE TEMP TABLE tmp_hist AS
SELECT o.pregunta_id,
       COUNT(*)                                        AS n,
       ROUND(100.0 * AVG(CASE WHEN r.es_correcta THEN 1 ELSE 0 END), 2) AS acierto
FROM respuestas_usuario r
JOIN sim_pregunta_origenes o ON o.pregunta_legacy_id = r.pregunta_id
GROUP BY o.pregunta_id;

-- Opción legacy elegida → opción del banco (por texto normalizado)
CREATE TEMP TABLE tmp_distractor AS
SELECT DISTINCT ON (x.pregunta_id) x.pregunta_id, x.opcion_id, x.n_opcion, x.n_total
FROM (
    SELECT o.pregunta_id, so.id AS opcion_id, COUNT(*) AS n_opcion,
           SUM(COUNT(*)) OVER (PARTITION BY o.pregunta_id) AS n_total
    FROM respuestas_usuario r
    JOIN sim_pregunta_origenes o ON o.pregunta_legacy_id = r.pregunta_id
    JOIN opciones_respuesta lo ON lo.id = r.opcion_seleccionada_id
    JOIN sim_opciones so ON so.pregunta_id = o.pregunta_id
        AND lower(regexp_replace(TRIM(so.texto), '\s+', ' ', 'g')) = lower(regexp_replace(TRIM(lo.texto_opcion), '\s+', ' ', 'g'))
    WHERE so.es_correcta = false
    GROUP BY o.pregunta_id, so.id
) x
ORDER BY x.pregunta_id, x.n_opcion DESC;

UPDATE sim_preguntas q SET
    respuestas_hist = h.n,
    acierto_hist    = h.acierto,
    dificultad      = CASE WHEN h.n >= 10 THEN (CASE WHEN h.acierto >= 80 THEN 1 WHEN h.acierto >= 55 THEN 2 ELSE 3 END) ELSE q.dificultad END
FROM tmp_hist h WHERE h.pregunta_id = q.id;

UPDATE sim_preguntas q SET
    distractor_id  = d.opcion_id,
    distractor_pct = ROUND(100.0 * d.n_opcion / NULLIF(d.n_total, 0), 2)
FROM tmp_distractor d
JOIN tmp_hist h ON h.pregunta_id = d.pregunta_id
WHERE d.pregunta_id = q.id AND h.n >= 10 AND d.n_opcion >= 3;

DROP TABLE tmp_distractor;
DROP TABLE tmp_hist;

-- ---------------------------------------------------------------------
-- 2. Repetición espaciada y confianza
-- ---------------------------------------------------------------------
ALTER TABLE sim_progreso
    ADD COLUMN IF NOT EXISTS facilidad         numeric(4,2) NOT NULL DEFAULT 2.5,
    ADD COLUMN IF NOT EXISTS intervalo_dias    int NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS proxima_revision  date,
    ADD COLUMN IF NOT EXISTS lapsos            int NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS errores_concepto  int NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS ultima_confianza  text;
CREATE INDEX IF NOT EXISTS idx_sim_progreso_revision ON sim_progreso (usuario_id, proxima_revision);

-- Progreso previo (antes del SM-2): programar según su estado
UPDATE sim_progreso SET
    intervalo_dias   = CASE WHEN ultima_correcta THEN LEAST(16, GREATEST(1, racha * 3)) ELSE 1 END,
    proxima_revision = (ultima_vez AT TIME ZONE 'America/Guayaquil')::date + CASE WHEN ultima_correcta THEN LEAST(16, GREATEST(1, racha * 3)) ELSE 1 END
WHERE proxima_revision IS NULL;

ALTER TABLE sim_sesion_preguntas ADD COLUMN IF NOT EXISTS confianza text;
ALTER TABLE sim_sesion_preguntas DROP CONSTRAINT IF EXISTS sim_sesion_preguntas_confianza_check;
ALTER TABLE sim_sesion_preguntas ADD CONSTRAINT sim_sesion_preguntas_confianza_check CHECK (confianza IS NULL OR confianza IN ('seguro', 'dudo', 'adivino'));

-- ---------------------------------------------------------------------
-- 3. Especialidad ↔ recursos del curso (clases y materiales)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sim_area_recursos (
    area_id   int  NOT NULL REFERENCES sim_areas(id) ON DELETE CASCADE,
    tipo      text NOT NULL CHECK (tipo IN ('clase', 'material')),
    ref_id    uuid NOT NULL,                    -- clases.id | materiales.id (sin FK: el legacy puede borrarse)
    origen    text NOT NULL DEFAULT 'auto' CHECK (origen IN ('auto', 'manual')),
    activo    boolean NOT NULL DEFAULT true,    -- false = descartado por un admin (no se vuelve a crear)
    creado_en timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (area_id, tipo, ref_id)
);
CREATE INDEX IF NOT EXISTS idx_sim_area_recursos_ref ON sim_area_recursos (tipo, ref_id);

-- Palabras clave por especialidad (regex sobre título en minúsculas y sin tildes)
CREATE TEMP TABLE kw (carrera text, slug text, patron text);
INSERT INTO kw VALUES
-- MEDICINA
('medicina','cardiologia',               'cardio|hipertension arterial|insuficiencia cardiaca|infarto|arritmi|valvul|medicina interna'),
('medicina','neumologia',                'neumo|respirator|asma|epoc|medicina interna'),
('medicina','gastroenterologia',         'gastro|digestiv|hepat|cirrosis|pancrea|medicina interna'),
('medicina','nefrologia',                'nefro|renal|rinon|hidroelectrolit|acido base|medicina interna'),
('medicina','endocrinologia',            'endocrin|diabetes|tiroid|metabolic|medicina interna'),
('medicina','hematologia-oncologia',     'hemato|oncolog|anemia|leucemia|coagulacion|cancer|medicina interna'),
('medicina','reumatologia',              'reumato|artritis|lupus|medicina interna'),
('medicina','infectologia',              'infecto|vih|tuberculosis|dengue|paludismo|vector|antibiotic|infeccios|medicina interna'),
('medicina','neurologia',                'neurolog|cerebrovascular|parkinson|epilep|convulsi|medicina interna'),
('medicina','psiquiatria',               'psiquiatr|salud mental|depresi|ansiedad'),
('medicina','dermatologia',              'dermato'),
('medicina','pediatria',                 'pediatr|neonat|recien nacido|aiepi|ninez|lactante|infancia'),
('medicina','ginecologia-obstetricia',   'gineco|obstetr|embaraz|parto|puerperio|prenatal|materna'),
('medicina','cirugia-general',           'cirugia general|quirurgic|trauma y atls|abdomen agudo|apendic|hernia'),
('medicina','traumatologia',             'traumato|ortoped|fractur'),
('medicina','urologia',                  'urolog|prostat|litiasis'),
('medicina','oftalmologia-orl',          'oftalmo|otorrino'),
('medicina','emergencias-toxicologia',   'emergenc|urgenc|shock|sincope|rcp|soporte vital|toxic|intoxic|bls|acls|reanimacion'),
('medicina','salud-publica-epidemiologia','salud publica|epidemiolog|comunitari|determinantes|vacun|inmuniz'),
('medicina','bioetica-legal',            'bioetic|etica|medicina legal|consentimiento'),
('medicina','farmacologia',              'farmaco|medicament'),
('medicina','ciencias-basicas',          'anatomia|fisiologia|bioquimic|histolog'),
-- ENFERMERÍA
('enfermeria','fundamentos-procedimientos','generalidades|cuidado enfermero|bioseguridad|\mpae\M|nanda|higiene y confort|sondas|cateter|ostomia|heridas|transfusion|seguridad del paciente|unidad del paciente|registros de enfermeria|signos vitales|nutricion parenteral|manual de enfermeria'),
('enfermeria','medico-quirurgica',       'cardiovascular|hipertension|infarto|insuficiencia cardiaca|tiroid|obesidad|cerebrovascular|neurolog|parkinson|digestiv|hepatic|cirrosis|vih|osteo|fractur|vector|dengue|paludismo|hidroelectrolit|acido base|quirurgic|instrumentista|oncolog|diabetes|respirator|neumonia|tuberculosis|manual de enfermeria'),
('enfermeria','materno-neonatal',        'mujer|embaraz|parto|puerperio|cesarea|prenatal|fetal|neonat|recien nacido|score mama|claves obstetricas|bilirrubina|fototerapia|esamyn|materna|reproductor'),
('enfermeria','pediatria',               'ninez|nino|adolescen|lactante|preescolar|escolar|pediatr|aiepi|crecimiento|infancia'),
('enfermeria','salud-comunitaria-publica','comunitari|intercultural|familiar|familia|\maps\M|determinantes|mais|visita domiciliaria|epidemiolog|vacun|inmuniz|\meni\M|esavi|control de la tuberculosis|dispensarizacio|familiograma|cerco|bioestadistica|sive|tasas|salud publica|expediente|historia clinica'),
('enfermeria','farmacologia-medicacion', 'farmaco|medicacion|medicament|soluciones|concentraciones|insulinoterapia|cuadro nacional'),
('enfermeria','urgencias-cuidados-criticos','urgenc|emergenc|rcp|reanimacion|oxigenoterapia|critic|shock|politrauma|intoxic|quemadura|convulsi|soporte vital'),
('enfermeria','salud-mental',            'salud mental|psiquiatr|duelo|paliativ'),
('enfermeria','gestion-bioetica-legal',  'administrativ|gestion|gobernanza|calidad|etica|legal|normativ|investigacion|metodolog|talento humano|educativ|proceso administrativo'),
('enfermeria','geriatria',               'adulto mayor|geronto|envejecimiento|geriatr'),
('enfermeria','ciencias-basicas',        'anatomia|fisiolog'),
-- ODONTOLOGÍA
('odontologia','cirugia-bucal-maxilofacial','cirugia|quirurgic|exodoncia|preprotesica|infecciones bucales|maxilofacial'),
('odontologia','endodoncia',             'endodon|pulpar|conducto'),
('odontologia','periodoncia',            'periodon|higiene oral|placa|gingiv'),
('odontologia','operatoria-restauradora','operatoria|cariosas|caries|restaurador|adhesiv|resina|amalgama'),
('odontologia','protesis',               'protesis|rehabilitacion oral|oclusion'),
('odontologia','ortodoncia',             'ortodon|maloclusion'),
('odontologia','odontopediatria',        'odontopediatr|nino|pediatric|deciduo|desarrollo dental|conducta'),
('odontologia','patologia-medicina-oral','patologia|tejidos blandos|tejidos duros|medicina oral|diagnostico clinico'),
('odontologia','radiologia-oral',        'radiolog|radiograf|imagenolog'),
('odontologia','farmacologia-anestesia', 'farmaco|anestes|analges|antiinflamator|antibacterian|antibiotic|medicament|cuadro nacional'),
('odontologia','salud-publica-bioetica', 'salud publica|bioetic|etica|desechos|epidemiolog|comunitari'),
('odontologia','ciencias-basicas',       'anatomia|histolog|fisiolog|embriolog'),
('odontologia','emergencias-medicas',    'urgenc|emergenc|soporte vital|medicina interna|cardiovascular|metabolic|respirator|coagulacion|embaraz|sistemic');

-- Títulos normalizados (minúsculas, sin tildes) y excluidos los genéricos (repasos, inducción, bancos, guías, rural)
CREATE TEMP TABLE tmp_clases AS
SELECT cl.id, cc.carrera,
       translate(lower(cl.titulo), 'áéíóúñü', 'aeiounu') AS t_clase,
       translate(lower(m.titulo),  'áéíóúñü', 'aeiounu') AS t_modulo
FROM clases cl
JOIN modulos m ON m.id = cl.modulo_id
JOIN cursos c ON c.id = m.curso_id AND c.activo
JOIN sim_cursos_carrera cc ON cc.curso_id = c.id
WHERE translate(lower(cl.titulo), 'áéíóúñü', 'aeiounu') !~ 'repaso|induccion|bienvenida|tutorial|reglamento|tips |dias antes|generalidades del examen|temas mas preguntados|preguntas tipo examen|simulacro'
  AND translate(lower(m.titulo), 'áéíóúñü', 'aeiounu') !~ 'rural|sgr|pras';

-- Clase: coincide por su propio título; si no, por el título del módulo
INSERT INTO sim_area_recursos (area_id, tipo, ref_id, origen)
SELECT DISTINCT a.id, 'clase', t.id, 'auto'
FROM tmp_clases t
JOIN kw ON kw.carrera = t.carrera
JOIN sim_areas a ON a.carrera = kw.carrera AND a.slug = kw.slug AND a.activa
WHERE t.t_clase ~ kw.patron
ON CONFLICT DO NOTHING;

INSERT INTO sim_area_recursos (area_id, tipo, ref_id, origen)
SELECT DISTINCT a.id, 'clase', t.id, 'auto'
FROM tmp_clases t
JOIN kw ON kw.carrera = t.carrera
JOIN sim_areas a ON a.carrera = kw.carrera AND a.slug = kw.slug AND a.activa
WHERE t.t_modulo ~ kw.patron
  AND NOT EXISTS (SELECT 1 FROM sim_area_recursos r WHERE r.tipo = 'clase' AND r.ref_id = t.id)
ON CONFLICT DO NOTHING;

-- Materiales (PDF del curso): por título
INSERT INTO sim_area_recursos (area_id, tipo, ref_id, origen)
SELECT DISTINCT a.id, 'material', mt.id, 'auto'
FROM materiales mt
JOIN cursos c ON c.id = mt.curso_id AND c.activo
JOIN sim_cursos_carrera cc ON cc.curso_id = c.id
JOIN kw ON kw.carrera = cc.carrera
JOIN sim_areas a ON a.carrera = kw.carrera AND a.slug = kw.slug AND a.activa
WHERE (mt.tipo_material = 'curso' OR mt.tipo_material IS NULL)
  AND translate(lower(mt.titulo), 'áéíóúñü', 'aeiounu') ~ kw.patron
  AND translate(lower(mt.titulo), 'áéíóúñü', 'aeiounu') !~ 'banco de preguntas|guia del estudiante|buen rural|pras|sgr|plantillas|ultimo examen|preguntas medicina'
ON CONFLICT DO NOTHING;

DROP TABLE tmp_clases;
DROP TABLE kw;

-- ---------------------------------------------------------------------
-- 4. Orígenes de sesión del entrenador
-- ---------------------------------------------------------------------
ALTER TABLE sim_sesiones DROP CONSTRAINT IF EXISTS sim_sesiones_origen_check;
ALTER TABLE sim_sesiones ADD CONSTRAINT sim_sesiones_origen_check
    CHECK (origen IN ('area', 'aleatorio', 'errores', 'adaptativo', 'simulacro', 'leccion', 'prueba_unidad',
                      'hoy', 'diagnostico', 'entrenar_area', 'examen_real'));

COMMIT;

-- Resumen
SELECT 'preguntas con historial' AS dato, COUNT(*) FROM sim_preguntas WHERE respuestas_hist IS NOT NULL
UNION ALL SELECT 'con dificultad', COUNT(*) FROM sim_preguntas WHERE dificultad IS NOT NULL
UNION ALL SELECT 'con distractor', COUNT(*) FROM sim_preguntas WHERE distractor_id IS NOT NULL
UNION ALL SELECT 'vinculos clase', COUNT(*) FROM sim_area_recursos WHERE tipo = 'clase'
UNION ALL SELECT 'vinculos material', COUNT(*) FROM sim_area_recursos WHERE tipo = 'material'
UNION ALL SELECT 'areas sin clases', COUNT(*) FROM sim_areas a WHERE a.activa AND a.slug <> 'otro' AND NOT EXISTS (SELECT 1 FROM sim_area_recursos r WHERE r.area_id = a.id AND r.tipo = 'clase');

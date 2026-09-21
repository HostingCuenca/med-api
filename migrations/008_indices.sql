-- =====================================================================
-- 008_indices.sql
-- Índices para las consultas calientes (legacy + módulos nuevos). Idempotente.
-- Producción tenía solo PKs + 3 índices en respuestas_usuario: intentos_simulacro y
-- opciones_respuesta se recorrían completos en cada listado de simulacros.
--
-- Desarrollo:  node migrations/run.js 008_indices.sql
-- Producción (sin bloquear escrituras, fuera de transacción, con psql):
--   sed 's/CREATE INDEX IF NOT EXISTS/CREATE INDEX CONCURRENTLY IF NOT EXISTS/; s/CREATE UNIQUE INDEX IF NOT EXISTS/CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS/' \
--       migrations/008_indices.sql | grep -v '^BEGIN\|^COMMIT' | psql "$DATABASE_URL"
-- =====================================================================

-- ---------- LEGACY ----------
CREATE INDEX IF NOT EXISTS idx_intentos_usuario_simulacro   ON intentos_simulacro (usuario_id, simulacro_id);
CREATE INDEX IF NOT EXISTS idx_intentos_simulacro_fecha     ON intentos_simulacro (simulacro_id, fecha_intento DESC);
CREATE INDEX IF NOT EXISTS idx_intentos_usuario_fecha       ON intentos_simulacro (usuario_id, fecha_intento DESC) WHERE puntaje IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_respuestas_intento           ON respuestas_usuario (intento_simulacro_id);
CREATE INDEX IF NOT EXISTS idx_respuestas_pregunta_correcta ON respuestas_usuario (pregunta_id, es_correcta);
CREATE INDEX IF NOT EXISTS idx_respuestas_opcion            ON respuestas_usuario (opcion_seleccionada_id);   -- FK ON DELETE CASCADE
CREATE INDEX IF NOT EXISTS idx_preguntas_simulacro          ON preguntas (simulacro_id, fecha_creacion);
CREATE INDEX IF NOT EXISTS idx_opciones_pregunta            ON opciones_respuesta (pregunta_id, orden);
CREATE INDEX IF NOT EXISTS idx_elementos_pregunta           ON elementos_pregunta (pregunta_id);
CREATE INDEX IF NOT EXISTS idx_inscripciones_curso_estado   ON inscripciones (curso_id, estado_pago);
CREATE INDEX IF NOT EXISTS idx_inscripciones_estado_fecha   ON inscripciones (estado_pago, fecha_inscripcion DESC);
CREATE INDEX IF NOT EXISTS idx_progreso_clases_clase        ON progreso_clases (clase_id);
CREATE INDEX IF NOT EXISTS idx_progreso_usuario_completada  ON progreso_clases (usuario_id, fecha_ultima_vista DESC) WHERE completada;
CREATE INDEX IF NOT EXISTS idx_modulos_curso                ON modulos (curso_id, orden);
CREATE INDEX IF NOT EXISTS idx_clases_modulo                ON clases (modulo_id, orden);
CREATE INDEX IF NOT EXISTS idx_simulacros_curso             ON simulacros (curso_id) WHERE activo;
CREATE INDEX IF NOT EXISTS idx_materiales_curso             ON materiales (curso_id);
CREATE INDEX IF NOT EXISTS idx_cursos_instructor            ON cursos (instructor_id);
CREATE INDEX IF NOT EXISTS idx_clases_virtuales_curso       ON clases_virtuales (curso_id, fecha_programada);
CREATE INDEX IF NOT EXISTS idx_canales_curso                ON canales_curso (curso_id);
CREATE INDEX IF NOT EXISTS idx_prt_expires                  ON password_reset_tokens (expires_at);
CREATE INDEX IF NOT EXISTS idx_evt_expires                  ON email_verification_tokens (expires_at);
CREATE INDEX IF NOT EXISTS idx_carrito_fecha                ON carrito_temporal (fecha_agregado);

-- ---------- SIMULADOR / ENTRENADOR ----------
CREATE INDEX IF NOT EXISTS idx_sim_origenes_curso_pregunta  ON sim_pregunta_origenes (curso_id, pregunta_id);      -- CTE "pool" (index-only)
CREATE INDEX IF NOT EXISTS idx_sim_progreso_pregunta        ON sim_progreso (pregunta_id);                         -- admin/preguntas + FK cascade
CREATE INDEX IF NOT EXISTS idx_sim_sesiones_usuario_carrera_fin ON sim_sesiones (usuario_id, carrera, finalizada_en DESC) WHERE estado = 'finalizada';
CREATE INDEX IF NOT EXISTS idx_sim_sesion_preguntas_opcion  ON sim_sesion_preguntas (opcion_id) WHERE opcion_id IS NOT NULL;   -- FK ON DELETE SET NULL
CREATE INDEX IF NOT EXISTS idx_sim_sesion_preguntas_sesion_resp ON sim_sesion_preguntas (sesion_id, respondida_en) WHERE respondida_en IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sim_preguntas_area_activa    ON sim_preguntas (area_id) WHERE activa;
CREATE INDEX IF NOT EXISTS idx_cronograma_marcas_item       ON cronograma_marcas (item_id);

-- Filas que se actualizan muchas veces: dejar hueco en la página para actualizaciones HOT (aplica a páginas nuevas)
ALTER TABLE sim_sesion_preguntas SET (fillfactor = 80);
ALTER TABLE sim_sesiones         SET (fillfactor = 80);
ALTER TABLE sim_progreso         SET (fillfactor = 80);
ALTER TABLE sim_usuario_stats    SET (fillfactor = 80);
ALTER TABLE progreso_clases      SET (fillfactor = 80);
ALTER TABLE biblioteca_lecturas  SET (fillfactor = 80);

ANALYZE;

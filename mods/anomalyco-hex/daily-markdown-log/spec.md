# Mod: Hex+ Auto-Log Diario en Markdown

## Objetivo
Cada vez que Hex registra una transcripción exitosa (`HistoryStore::record`), debe añadir automáticamente una entrada al archivo Markdown diario del usuario:

- **Ruta en Windows:** `%USERPROFILE%\HexLogs\YYYY-MM-DD.md`
- **Ruta en Linux/macOS:** `~/HexLogs/YYYY-MM-DD.md`
- La carpeta `HexLogs` se crea automáticamente si no existe.

## Formato del archivo Markdown
- Si el archivo del día todavía no existe, comienza con una cabecera:
  `# Hex Dictation Log — YYYY-MM-DD`
- Cada transcripción añade una línea/bloque con:
  `- **[HH:MM:SS UTC]** *(AppName · Kind)*: texto transcrito`
  (si no hay `application`, se omite `AppName · `; si el texto tiene múltiples líneas, se indenta limpiamente).
- Si `final_text.trim()` está vacío, no escribe nada.

## Restricciones técnicas y de seguridad (obligatorias)
1. **Cero dependencias nuevas:** NO modificar `Cargo.toml` ni `Cargo.lock` (reutilizar `dirs::home_dir()` ya presente en `Cargo.toml` y calcular fecha/hora UTC pura desde `now_ms: u64`).
2. **Cumplir `clippy.toml` de Hex:** NO usar `std::env::var` ni `std::time::SystemTime::now`. Pasar `cargo fmt --check` y `cargo clippy --release --all-targets -- -D warnings`.
3. **Nunca romper el dictado:** Cualquier error de escritura en disco se registra con `tracing::warn!` y jamás hace fallar `HistoryStore::record`.
4. **Tests aislados (no ensuciar el HOME real):**
   - Bajo `#[cfg(not(test))]`, `HistoryStore::record` llama a `daily_markdown_log::append_default(&draft, now_ms)`.
   - Exponer `append_to_dir(dir: &Path, draft: &HistoryDraft, now_ms: u64) -> io::Result<()>` con tests unitarios en `src/history/daily_markdown_log.rs` que verifiquen:
     - Conversión de `now_ms` a `YYYY-MM-DD` y `HH:MM:SS` (incluyendo años bisiestos).
     - Creación automática del directorio y cabecera del archivo diario.
     - Adición acumulativa de múltiples dictados en el mismo día sin sobrescribir los anteriores.
     - Ignorar transcripciones vacías o solo con espacios.
5. **Auditoría:** Solo tocar `src/history.rs` y crear `src/history/daily_markdown_log.rs`. Sin llamadas de red, sin `Command::new`, sin `unsafe`.

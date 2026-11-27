# ME4 reference folder

Put the documents supplied for the ME4 check in this folder. The service re-reads
the folder when its file set changes and uses the most relevant excerpts as chat
context.

Plain text, Markdown, CSV, JSON, HTML, XML, YAML, and common source files work
without extra software. PDF extraction uses `pdftotext` when it is installed;
DOCX/PPTX/XLSX extraction uses `tar`/`unzip` when available. Unsupported files
are listed but not indexed.

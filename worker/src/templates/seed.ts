/**
 * Built-in templates. Their D1 rows are inserted by worker/migrations/0400_templates.sql
 * (fixed ids below, version 1); the zip is built from these sources and written to R2 the first
 * time it is needed (see store.ts `getTemplateZip`). Their PDFs are bundled as static assets
 * (frontend/web/public/seed-templates/<id>.pdf) and copied to R2 on first preview (`ensureSeedPdf`).
 * After editing a source here, regenerate its PDF (TeX Live 2025, e.g. the texlive/texlive:TL2025-historic
 * image: `latexmk -pdf main.tex`); see frontend/PATCHES.md "seed-templates".
 */
import { strToU8, zipSync } from 'fflate'

export interface SeedTemplate {
  id: string
  name: string
  mainFile: string
  files: Record<string, string>
}

const ARTICLE_MAIN = String.raw`\documentclass[11pt,a4paper]{article}

% ---------- Packages ----------
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage{lmodern}
\usepackage[english]{babel}
\usepackage[margin=2.5cm]{geometry}
\usepackage{amsmath,amssymb,amsthm}
\usepackage{graphicx}
\usepackage{booktabs}
\usepackage{siunitx}
\usepackage{tikz}
\usepackage[numbers]{natbib}
\usepackage[colorlinks=true,allcolors=blue]{hyperref}
\usepackage[capitalise]{cleveref}

\newtheorem{theorem}{Theorem}
\newtheorem{lemma}[theorem]{Lemma}
\theoremstyle{definition}
\newtheorem{definition}[theorem]{Definition}

\newcommand{\R}{\mathbb{R}}
\DeclareMathOperator*{\argmin}{arg\,min}

\title{A Short Article Title}
\author{First Author\thanks{Department, University, \texttt{first@example.org}} \and Second Author}
\date{\today}

\begin{document}
\maketitle

\begin{abstract}
Summarise the problem, the approach and the main result in a few sentences.
Keep the abstract self-contained: no citations and no undefined abbreviations.
\end{abstract}

\section{Introduction}
\label{sec:intro}
State the question and why it matters. Related work is discussed in
\cref{sec:related}; our method follows in \cref{sec:method}. Classic references
on typesetting are \citet{knuth1984} and \citet{lamport1994}.

\section{Related work}
\label{sec:related}
Position the paper with respect to prior work~\cite{knuth1984,lamport1994}.

\section{Method}
\label{sec:method}
\begin{definition}
A loss $\ell\colon \R^n \to \R$ is \emph{convex} if
$\ell(\lambda x + (1-\lambda) y) \le \lambda \ell(x) + (1-\lambda)\ell(y)$
for all $x, y \in \R^n$ and $\lambda \in [0,1]$.
\end{definition}
We estimate the parameters by
\begin{equation}
  \hat\theta = \argmin_{\theta \in \R^n} \frac{1}{N} \sum_{i=1}^{N} \ell(y_i, f_\theta(x_i)) + \lambda \lVert \theta \rVert_2^2 .
  \label{eq:objective}
\end{equation}

\begin{theorem}
If $\ell$ is convex and $\lambda > 0$, then \cref{eq:objective} has a unique minimiser.
\end{theorem}
\begin{proof}
The objective is strictly convex as the sum of a convex and a strictly convex function.
\end{proof}

\section{Results}
\Cref{tab:results} lists the measurements and \cref{fig:sketch} shows a sketch.

\begin{table}[ht]
  \centering
  \caption{Example results (mean of five runs).}
  \label{tab:results}
  \begin{tabular}{l S[table-format=2.1] S[table-format=1.3]}
    \toprule
    Method & {Time (\si{\second})} & {Error} \\
    \midrule
    Baseline & 12.4 & 0.153 \\
    Ours     &  8.7 & 0.091 \\
    \bottomrule
  \end{tabular}
\end{table}

\begin{figure}[ht]
  \centering
  \begin{tikzpicture}[scale=0.9]
    \draw[->] (0,0) -- (5.2,0) node[right] {$x$};
    \draw[->] (0,0) -- (0,3.2) node[above] {$y$};
    \draw[thick,blue,domain=0:5,smooth] plot (\x, {0.1*\x*\x + 0.3});
    \foreach \p in {(0.5,0.4),(1.5,0.6),(2.5,1.1),(3.5,1.4),(4.5,2.5)} \fill[red] \p circle (2pt);
  \end{tikzpicture}
  \caption{A fitted curve (blue) and observations (red).}
  \label{fig:sketch}
\end{figure}

\section{Conclusion}
Summarise the findings and list open questions.

\bibliographystyle{plainnat}
\bibliography{references}

\end{document}
`

const REFERENCES_BIB = String.raw`@book{knuth1984,
  author    = {Donald E. Knuth},
  title     = {The {\TeX}book},
  publisher = {Addison-Wesley},
  year      = {1984}
}

@book{lamport1994,
  author    = {Leslie Lamport},
  title     = {{\LaTeX}: A Document Preparation System},
  edition   = {2nd},
  publisher = {Addison-Wesley},
  year      = {1994}
}
`

const REPORT_MAIN = String.raw`\documentclass[11pt,a4paper,oneside]{report}

\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage{lmodern}
\usepackage[english]{babel}
\usepackage[margin=2.5cm]{geometry}
\usepackage{amsmath,amssymb}
\usepackage{graphicx}
\usepackage{booktabs}
\usepackage{xcolor}
\usepackage{fancyhdr}
\usepackage[nottoc]{tocbibind}
\usepackage[colorlinks=true,linkcolor=black,citecolor=blue,urlcolor=blue]{hyperref}

\pagestyle{fancy}
\fancyhf{}
\fancyhead[L]{\leftmark}
\fancyfoot[C]{\thepage}
\renewcommand{\headrulewidth}{0.4pt}

\newcommand{\reporttitle}{Project Report Title}
\newcommand{\reportauthor}{Your Name}

\begin{document}

\begin{titlepage}
  \centering
  \vspace*{3cm}
  {\Huge\bfseries \reporttitle\par}
  \vspace{1.5cm}
  {\Large \reportauthor\par}
  \vspace{0.5cm}
  {\large Organisation or Course\par}
  \vfill
  {\large \today\par}
\end{titlepage}

\pagenumbering{roman}
\begin{abstract}
One paragraph describing the purpose, approach and key outcomes of the report.
\end{abstract}

\tableofcontents
\listoffigures
\listoftables

\clearpage
\pagenumbering{arabic}

\input{chapters/introduction}
\input{chapters/method}
\input{chapters/results}

\chapter{Conclusion}
Summarise what was achieved and recommend next steps.

\appendix
\chapter{Additional material}
Put long tables, derivations or code listings here.

\bibliographystyle{plain}
\bibliography{references}

\end{document}
`

const REPORT_INTRO = String.raw`\chapter{Introduction}
\label{chap:intro}

\section{Background}
Describe the context and motivation. Cite sources such as \cite{lamport1994}.

\section{Objectives}
\begin{enumerate}
  \item First objective.
  \item Second objective.
  \item Third objective.
\end{enumerate}

\section{Structure of this report}
Chapter~\ref{chap:method} describes the method and Chapter~\ref{chap:results} the results.
`

const REPORT_METHOD = String.raw`\chapter{Method}
\label{chap:method}

\section{Approach}
Explain the approach. Equations are numbered per chapter:
\begin{equation}
  E = \sum_{i=1}^{n} \frac{1}{2} m_i v_i^2 .
  \label{eq:energy}
\end{equation}

\section{Data}
Describe data sources, collection and preprocessing.
`

const REPORT_RESULTS = String.raw`\chapter{Results}
\label{chap:results}

Table~\ref{tab:summary} summarises the results; Figure~\ref{fig:placeholder} is a placeholder figure.

\begin{table}[ht]
  \centering
  \caption{Summary of results.}
  \label{tab:summary}
  \begin{tabular}{lrr}
    \toprule
    Experiment & Value & Change \\
    \midrule
    A & 42.0 & +3.1\% \\
    B & 37.5 & $-$1.2\% \\
    \bottomrule
  \end{tabular}
\end{table}

\begin{figure}[ht]
  \centering
  \fbox{\parbox[c][4cm][c]{0.6\textwidth}{\centering Replace with \texttt{\textbackslash includegraphics\{figure\}}}}
  \caption{Placeholder figure.}
  \label{fig:placeholder}
\end{figure}

\section{Discussion}
Interpret the results and discuss limitations.
`

const BEAMER_MAIN = String.raw`\documentclass[aspectratio=169]{beamer}

\usetheme{Madrid}
\usecolortheme{default}
\setbeamertemplate{navigation symbols}{}

\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage{lmodern}
\usepackage{amsmath}
\usepackage{booktabs}
\usepackage{tikz}
\usetikzlibrary{arrows.meta,positioning}

\title[Short title]{Presentation Title}
\subtitle{An optional subtitle}
\author[A. Author]{Alex Author}
\institute[Org]{Organisation}
\date{\today}

\AtBeginSection[]{
  \begin{frame}{Outline}
    \tableofcontents[currentsection]
  \end{frame}
}

\begin{document}

\begin{frame}
  \titlepage
\end{frame}

\begin{frame}{Outline}
  \tableofcontents
\end{frame}

\section{Introduction}

\begin{frame}{Motivation}
  \begin{itemize}
    \item<1-> State the problem
    \item<2-> Explain why it matters
    \item<3-> Preview the main result
  \end{itemize}
\end{frame}

\begin{frame}{Two columns}
  \begin{columns}[T]
    \begin{column}{0.48\textwidth}
      \begin{block}{Idea}
        Short explanation of the key idea.
      \end{block}
      \begin{alertblock}{Caveat}
        Something to keep in mind.
      \end{alertblock}
    \end{column}
    \begin{column}{0.48\textwidth}
      \begin{exampleblock}{Example}
        \[ f(x) = \int_{-\infty}^{x} e^{-t^2}\,\mathrm{d}t \]
      \end{exampleblock}
    \end{column}
  \end{columns}
\end{frame}

\section{Method}

\begin{frame}{Pipeline}
  \centering
  \begin{tikzpicture}[node distance=1.2cm, box/.style={draw, rounded corners, fill=blue!10, minimum width=2.4cm, minimum height=0.9cm}, >=Stealth]
    \node[box] (in) {Input};
    \node[box, right=of in] (proc) {Processing};
    \node[box, right=of proc] (out) {Output};
    \draw[->, thick] (in) -- (proc);
    \draw[->, thick] (proc) -- (out);
  \end{tikzpicture}
\end{frame}

\section{Results}

\begin{frame}{Results}
  \begin{table}
    \centering
    \begin{tabular}{lcc}
      \toprule
      Method & Accuracy & Time \\
      \midrule
      Baseline & 0.81 & 12 s \\
      Ours & \textbf{0.89} & \textbf{8 s} \\
      \bottomrule
    \end{tabular}
  \end{table}
\end{frame}

\begin{frame}{Summary}
  \begin{enumerate}
    \item First takeaway
    \item Second takeaway
  \end{enumerate}
  \vfill
  \centering \Large Questions?
\end{frame}

\end{document}
`

export const SEED_TEMPLATES: SeedTemplate[] = [
  {
    id: '5eed00000000000000000001',
    name: 'Journal Article',
    mainFile: 'main.tex',
    files: { 'main.tex': ARTICLE_MAIN, 'references.bib': REFERENCES_BIB },
  },
  {
    id: '5eed00000000000000000002',
    name: 'Technical Report',
    mainFile: 'main.tex',
    files: {
      'main.tex': REPORT_MAIN,
      'chapters/introduction.tex': REPORT_INTRO,
      'chapters/method.tex': REPORT_METHOD,
      'chapters/results.tex': REPORT_RESULTS,
      'references.bib': REFERENCES_BIB,
    },
  },
  {
    id: '5eed00000000000000000003',
    name: 'Beamer Presentation',
    mainFile: 'main.tex',
    files: { 'main.tex': BEAMER_MAIN },
  },
]

export const seedTemplate = (id: string) => SEED_TEMPLATES.find(t => t.id === id)

export function seedZip(seed: SeedTemplate): Uint8Array {
  const files: Record<string, Uint8Array> = {}
  for (const [path, text] of Object.entries(seed.files)) files[path] = strToU8(text)
  return zipSync(files, { level: 6 })
}

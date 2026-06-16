import express from "express";
import { query, pool } from "../db.js";
import { requireAuth, requireRole } from "../middleware/auth.js";

const router = express.Router();

// POST /api/results - submit a finished exam attempt
// body: { exam_id, started_at, answers: [{ question_id, selected_choice_ids: [...], time_spent_seconds }] }
router.post("/", requireAuth, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { exam_id, started_at, answers } = req.body;
    if (!exam_id || !Array.isArray(answers)) {
      return res.status(400).json({ error: "exam_id and answers are required" });
    }

    // Load correct choices for every question in this exam
    const correctRes = await query(
      `SELECT q.id AS question_id, c.id AS choice_id
       FROM questions q
       JOIN choices c ON c.question_id = q.id
       WHERE q.exam_id = $1 AND c.is_correct = true`,
      [exam_id]
    );

    const correctByQuestion = {};
    for (const row of correctRes.rows) {
      if (!correctByQuestion[row.question_id]) correctByQuestion[row.question_id] = new Set();
      correctByQuestion[row.question_id].add(row.choice_id);
    }

    const totalQuestions = Object.keys(correctByQuestion).length;
    let correctCount = 0;

    const gradedAnswers = answers.map((a) => {
      const correctSet = correctByQuestion[a.question_id] || new Set();
      const selected = new Set(a.selected_choice_ids || []);
      const isCorrect =
        selected.size === correctSet.size &&
        [...selected].every((id) => correctSet.has(id));
      if (isCorrect) correctCount++;
      return { ...a, is_correct: isCorrect };
    });

    const percentage = totalQuestions > 0 ? Math.round((correctCount / totalQuestions) * 100) : 0;

    await client.query("BEGIN");

    const resultInsert = await client.query(
      `INSERT INTO results (exam_id, student_id, score, total, percentage, started_at, submitted_at)
       VALUES ($1, $2, $3, $4, $5, $6, now()) RETURNING *`,
      [exam_id, req.user.id, correctCount, totalQuestions, percentage, started_at || null]
    );
    const result = resultInsert.rows[0];

    for (const a of gradedAnswers) {
      await client.query(
        `INSERT INTO answers (result_id, question_id, selected_choice_ids, is_correct, time_spent_seconds)
         VALUES ($1, $2, $3, $4, $5)`,
        [result.id, a.question_id, a.selected_choice_ids || [], a.is_correct, a.time_spent_seconds || null]
      );
    }

    await client.query("COMMIT");
    res.status(201).json({ ...result, answers: gradedAnswers });
  } catch (err) {
    await client.query("ROLLBACK");
    next(err);
  } finally {
    client.release();
  }
});

// GET /api/results/me - logged-in student's own results
router.get("/me", requireAuth, async (req, res, next) => {
  try {
    const result = await query(
      `SELECT r.*, e.title AS exam_title
       FROM results r
       JOIN exams e ON e.id = r.exam_id
       WHERE r.student_id = $1
       ORDER BY r.submitted_at DESC`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (err) {
    next(err);
  }
});

// GET /api/results/exam/:examId - all results for an exam (teacher/admin, owner only)
router.get("/exam/:examId", requireAuth, requireRole("teacher", "admin"), async (req, res, next) => {
  try {
    const exam = await query("SELECT created_by FROM exams WHERE id = $1", [req.params.examId]);
    if (!exam.rows[0]) return res.status(404).json({ error: "Exam not found" });
    if (exam.rows[0].created_by !== req.user.id && req.user.role !== "admin") {
      return res.status(403).json({ error: "Access denied" });
    }

    const result = await query(
      `SELECT r.*, u.name AS student_name, u.email AS student_email
       FROM results r
       JOIN users u ON u.id = r.student_id
       WHERE r.exam_id = $1
       ORDER BY r.submitted_at DESC`,
      [req.params.examId]
    );
    res.json(result.rows);
  } catch (err) {
    next(err);
  }
});

// GET /api/results/:id/details - full review (correction) for one attempt
router.get("/:id/details", requireAuth, async (req, res, next) => {
  try {
    const resultRes = await query("SELECT * FROM results WHERE id = $1", [req.params.id]);
    const result = resultRes.rows[0];
    if (!result) return res.status(404).json({ error: "Result not found" });

    const isOwner = result.student_id === req.user.id;
    const isStaff = req.user.role === "teacher" || req.user.role === "admin";
    if (!isOwner && !isStaff) return res.status(403).json({ error: "Access denied" });

    const answersRes = await query(
      `SELECT a.*, q.question_text, q.solution_text, q.resource_url, q.topic
       FROM answers a
       JOIN questions q ON q.id = a.question_id
       WHERE a.result_id = $1
       ORDER BY q.position ASC, q.id ASC`,
      [req.params.id]
    );

    const questionIds = answersRes.rows.map((a) => a.question_id);
    let choicesByQuestion = {};
    if (questionIds.length > 0) {
      const choicesRes = await query(
        `SELECT id, question_id, choice_text, is_correct, position
         FROM choices WHERE question_id = ANY($1) ORDER BY position ASC, id ASC`,
        [questionIds]
      );
      for (const c of choicesRes.rows) {
        if (!choicesByQuestion[c.question_id]) choicesByQuestion[c.question_id] = [];
        choicesByQuestion[c.question_id].push(c);
      }
    }

    const answers = answersRes.rows.map((a) => ({
      ...a,
      choices: choicesByQuestion[a.question_id] || [],
    }));

    res.json({ ...result, answers });
  } catch (err) {
    next(err);
  }
});

export default router;

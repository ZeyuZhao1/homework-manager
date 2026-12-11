export function selectedCourseId(courses: { id: string; semester_id: string }[], semesterId: string, current: string): string {
  const inSemester = courses.filter(course => course.semester_id === semesterId)
  return inSemester.some(course => course.id === current) ? current : inSemester[0]?.id || ''
}

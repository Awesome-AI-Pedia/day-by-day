import {createElement, Notebook, NotebookPen, Plus, PenLine, Pin, Star, Clock3, Inbox,
  Folder, FolderPlus, Trash2, LockKeyhole, LockKeyholeOpen, Search, LayoutGrid, List,
  Ellipsis, Maximize2, Minimize2, Paperclip, CalendarPlus, ArrowLeft, ArrowRight, CalendarDays,
  FileText, Tags, PanelLeft, ShieldCheck, Shuffle, ChevronDown, RotateCcw, Check, X,
  BookOpen, Cloud, History, Settings2, Bell, SquareArrowOutUpRight, Layers, Fingerprint, Feather} from 'lucide';

const icons = {Notebook, NotebookPen, Plus, PenLine, Pin, Star, Clock3, Inbox,
  Folder, FolderPlus, Trash2, LockKeyhole, LockKeyholeOpen, Search, LayoutGrid, List,
  Ellipsis, Maximize2, Minimize2, Paperclip, CalendarPlus, ArrowLeft, ArrowRight, CalendarDays,
  FileText, Tags, PanelLeft, ShieldCheck, Shuffle, ChevronDown, RotateCcw, Check, X,
  BookOpen, Cloud, History, Settings2, Bell, SquareArrowOutUpRight, Layers, Fingerprint, Feather};

export function icon(name, size = 16) {
  const svg = createElement(icons[name], {width: size, height: size, 'stroke-width': 1.65});
  svg.setAttribute('aria-hidden', 'true');
  return svg;
}
